// SPDX-License-Identifier: Apache-2.0

/**
 * What a person said about a saved memory: pinned, replaced by another one, no longer true. Kept beside the observation
 * and never inside it, so the observer's text, its content hash and Cloud Sync's copy stay as they were written.
 *
 * The two tables are created on every open and take NO schema version. They only add; an older or an upstream claude-mem
 * ignores them, so the database can still be opened after a downgrade (a version bump would make it refuse, #3609), and
 * its deletes still clean them up through the foreign keys. They are local to this machine: Cloud Sync does not carry them.
 */
import type { Database } from 'bun:sqlite';
import {
  MEMORY_STANDINGS, type CurationAction, type CurationLogEntry, type MemoryCard, type MemoryStanding,
} from '../../../ui/memory-standing.js';

export function ensureCurationTables(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS memory_curation (
    observation_id INTEGER PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
    standing TEXT NOT NULL DEFAULT 'holds' CHECK (standing IN (${MEMORY_STANDINGS.map(state => `'${state}'`).join(', ')})),
    replaced_by INTEGER REFERENCES observations(id) ON DELETE SET NULL,
    pinned_at_epoch INTEGER,
    updated_at_epoch INTEGER NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_memory_curation_replaced_by ON memory_curation(replaced_by)');
  db.run(`CREATE TABLE IF NOT EXISTS memory_curation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observation_id INTEGER NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    other_id INTEGER REFERENCES observations(id) ON DELETE SET NULL,
    at_epoch INTEGER NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_memory_curation_log_observation ON memory_curation_log(observation_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_memory_curation_log_other ON memory_curation_log(other_id)');
}

/** False on a read-only open of a database no current worker has opened yet: then every memory holds. */
export function hasCurationTables(db: Database): boolean {
  const statement = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_curation'");
  try { return statement.get() != null; } finally { statement.finalize(); }
}

/** SQL that is true for a memory still in force; `alias` is an observations alias. */
export function stillHoldsSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM memory_curation mc WHERE mc.observation_id = ${alias}.id AND mc.standing <> 'holds')`;
}

/** The columns and join every card is read with. */
export const CARD_COLUMNS = `o.id, o.project, o.type, COALESCE(NULLIF(TRIM(o.title), ''), 'Untitled') AS title, o.created_at_epoch,
  COALESCE(c.standing, 'holds') AS standing, c.pinned_at_epoch IS NOT NULL AS pinned, c.replaced_by`;
export const CARD_JOIN = 'LEFT JOIN memory_curation c ON c.observation_id = o.id';

export type CardRow = Omit<MemoryCard, 'pinned'> & { pinned: number };

export function toCard(row: CardRow): MemoryCard {
  return {
    id: row.id, project: row.project, type: row.type, title: row.title, created_at_epoch: row.created_at_epoch,
    standing: row.standing, pinned: row.pinned === 1, replaced_by: row.replaced_by,
  };
}

/** Cards by id, in the order asked; ids that are gone are left out. */
export function cardsByIds(db: Database, ids: readonly number[]): MemoryCard[] {
  if (ids.length === 0) return [];
  const rows = db.query(`SELECT ${CARD_COLUMNS} FROM observations o ${CARD_JOIN}
    WHERE o.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as CardRow[];
  const byId = new Map(rows.map(row => [row.id, toCard(row)]));
  return ids.flatMap(id => byId.get(id) ?? []);
}

export class CurationError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'CurationError';
  }
}

/** A memory and every version after it, in order. */
function replacementChain(db: Database, id: number): number[] {
  const next = db.query("SELECT replaced_by FROM memory_curation WHERE observation_id = ? AND standing = 'replaced'");
  const chain = [id];
  for (;;) {
    const row = next.get(chain.at(-1)!) as { replaced_by: number | null } | null;
    if (!row?.replaced_by || chain.includes(row.replaced_by)) return chain;
    chain.push(row.replaced_by);
  }
}

/** The end of a replacement chain: the memory that holds now, or the last one known. */
export function currentVersionOf(db: Database, id: number): number {
  return replacementChain(db, id).at(-1)!;
}

/**
 * The one writer of a memory's standing. Every id takes the action or none does. A step that changes nothing (pinning a
 * pinned memory) writes no log line, so a repeated request leaves the same record as one.
 */
export function applyCuration(
  db: Database,
  input: { ids: readonly number[]; action: CurationAction; otherId?: number; now?: number },
): MemoryCard[] {
  const { action, otherId, now = Date.now() } = input;
  const ids = [...new Set(input.ids)];
  const needsOther = action === 'replace' || action === 'not_replaced' || action === 'correct';
  if (needsOther && otherId === undefined) throw new CurationError(400, `${action} needs the other memory`);

  return db.transaction(() => {
    const before = new Map(cardsByIds(db, ids).map(card => [card.id, card]));
    const missing = ids.find(id => !before.has(id));
    if (missing !== undefined) throw new CurationError(404, `Memory #${missing} not found`);
    if (needsOther) {
      if (ids.includes(otherId!)) throw new CurationError(400, 'A memory cannot replace itself');
      if (cardsByIds(db, [otherId!]).length === 0) throw new CurationError(404, `Memory #${otherId} not found`);
      if (action !== 'not_replaced') {
        // Any link, not only the last: replacing the middle of a chain with its start closes a loop too.
        const later = replacementChain(db, otherId!).find(id => ids.includes(id));
        if (later !== undefined) throw new CurationError(409, `Memory #${otherId} was itself replaced by #${later}`);
      }
    }
    const setStanding = db.query(`INSERT INTO memory_curation (observation_id, standing, replaced_by, updated_at_epoch) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(observation_id) DO UPDATE SET standing = ?2, replaced_by = ?3, updated_at_epoch = ?4`);
    const setPin = db.query(`INSERT INTO memory_curation (observation_id, pinned_at_epoch, updated_at_epoch) VALUES (?1, ?2, ?3)
      ON CONFLICT(observation_id) DO UPDATE SET pinned_at_epoch = ?2, updated_at_epoch = ?3`);
    const judged = db.query("SELECT 1 FROM memory_curation_log WHERE observation_id = ? AND action = 'not_replaced' AND other_id = ?");
    const log = db.query('INSERT INTO memory_curation_log (observation_id, action, other_id, at_epoch) VALUES (?, ?, ?, ?)');

    const move = (card: MemoryCard, standing: MemoryStanding, replacedBy: number | null): boolean => {
      if (card.standing === standing && card.replaced_by === replacedBy) return false;
      setStanding.run(card.id, standing, replacedBy, now);
      return true;
    };
    for (const card of before.values()) {
      let changed: boolean;
      switch (action) {
        case 'pin': changed = !card.pinned; if (changed) setPin.run(card.id, now, now); break;
        case 'unpin': changed = card.pinned; if (changed) setPin.run(card.id, null, now); break;
        case 'replace':
        case 'correct':
          changed = move(card, 'replaced', otherId!);
          // The pin was for the claim, so it goes on with the version that now makes it.
          if (changed && card.pinned) { setPin.run(card.id, null, now); setPin.run(otherId!, now, now); }
          break;
        case 'retire':
          changed = move(card, 'retired', null);
          if (changed && card.pinned) setPin.run(card.id, null, now);
          break;
        case 'restore': changed = move(card, 'holds', null); break;
        case 'not_replaced': changed = judged.get(card.id, otherId!) == null; break;
      }
      if (changed) log.run(card.id, action, needsOther ? otherId! : null, now);
    }
    return cardsByIds(db, ids);
  }).immediate();
}

/** Newest first. */
export function curationHistory(db: Database, id: number): CurationLogEntry[] {
  const rows = db.query(`SELECT action, other_id, at_epoch FROM memory_curation_log
    WHERE observation_id = ? ORDER BY id DESC LIMIT 50`).all(id) as Array<{ action: CurationAction; other_id: number | null; at_epoch: number }>;
  const others = new Map(cardsByIds(db, rows.flatMap(row => row.other_id ?? [])).map(card => [card.id, card]));
  return rows.map(row => ({ action: row.action, other: row.other_id === null ? null : others.get(row.other_id) ?? null, at_epoch: row.at_epoch }));
}
