// SPDX-License-Identifier: Apache-2.0

/** Reads that connect a memory to what came before it, what came after it and where it came from. SQLite only. */
import type { Database } from 'bun:sqlite';
import type {
  BriefSession, FileNeighbour, MemoryCard, MemoryDossier, MemoryStanding, ProjectBrief, RecallRow, SuccessorEvidence,
} from '../../../ui/memory-standing.js';
import { stripMemoryTags } from '../../../utils/tag-stripping.js';
import { projectReadKeys, projectScopeSql } from '../../sqlite/project-read-keys.js';
import { CARD_COLUMNS, CARD_JOIN, cardsByIds, curationHistory, currentVersionOf, hasCurationTables, stillHoldsSql, toCard, type CardRow } from './curation-store.js';
import { claimAgainst, replacementClaims } from './successors.js';

const NEIGHBOURS = 6;
/** Later (or earlier) memories read per lookup. A file every change touches (package.json) has thousands. */
const NEIGHBOUR_POOL = 300;
const EXCERPT_CHARS = 240;

/** Rows that record a choice and its reasons: what a returning developer needs and recency drops first. */
export const DECISION_SQL = `(o.type = 'decision' OR o.concepts LIKE '%"trade-off"%')`;
const GOTCHA_SQL = `o.concepts LIKE '%"gotcha"%'`;
/** Only text that can hold a claim is read into JavaScript; successors.ts decides. */
const CLAIM_SQL = `(COALESCE(o.title,'') || ' ' || COALESCE(o.subtitle,'') || ' ' || COALESCE(o.narrative,'') || ' ' || COALESCE(o.facts,'')) `;
const CLAIM_WORDS = ['replac', 'supersed', 'instead of', 'rather than', ' from ', 'no longer', 'removed', 'dropped', 'retired', 'deprecated', 'reverted', 'deleted'];
// LIMIT keeps SQLite from folding the subquery away, so the text is put together once for each row and not once for each word.
const MAY_CLAIM_SQL = `(SELECT ${CLAIM_WORDS.map(word => `claim.text LIKE '%${word}%'`).join(' OR ')} FROM (SELECT ${CLAIM_SQL} AS text LIMIT 1) claim)`;

function list(json: string | null): string[] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function excerpt(text: string | null): string | null {
  const flat = text?.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length <= EXCERPT_CHARS ? flat : `${flat.slice(0, EXCERPT_CHARS).replace(/\s+\S*$/, '')}…`;
}

interface SharedRow extends CardRow { shared: string; subtitle: string | null; narrative: string | null; facts: string | null; may_claim: number }

/** Memories of the same project that name one of this memory's files, on one side of it in time, nearest first. */
function sharingFiles(db: Database, of: MemoryCard, keys: string[], side: 'earlier' | 'later', claimsOnly = false): SharedRow[] {
  const scope = projectScopeSql('o', keys, { includeMerged: true });
  const [sign, order] = side === 'later' ? ['>', 'ASC'] : ['<', 'DESC'];
  return db.query(`WITH near AS (
      SELECT o.id AS near_id, json_group_array(f.path) AS shared
      FROM observation_files mine
      JOIN observation_files f ON f.path = mine.path
      JOIN observations o ON o.id = f.observation_id
      WHERE mine.observation_id = ? AND (o.created_at_epoch, o.id) ${sign} (?, ?) AND ${scope.sql}
        ${claimsOnly ? `AND ${MAY_CLAIM_SQL}` : ''}
      GROUP BY o.id ORDER BY o.created_at_epoch ${order}, o.id ${order} LIMIT ${NEIGHBOUR_POOL})
    SELECT ${CARD_COLUMNS}, near.shared, o.subtitle, o.narrative, o.facts
    FROM near JOIN observations o ON o.id = near.near_id ${CARD_JOIN}
    ORDER BY o.created_at_epoch ${order}, o.id ${order}`)
    .all(of.id, of.created_at_epoch, of.id, ...scope.params) as SharedRow[];
}

function evidenceAgainst(older: MemoryCard, later: SharedRow[]): SuccessorEvidence[] {
  return later.flatMap(row => {
    const claim = claimAgainst(replacementClaims([row.title, row.subtitle, row.narrative, ...list(row.facts)]), row.title, older.title);
    return claim ? [{ memory: toCard(row), sentence: claim.sentence, terms: claim.terms, sharedFiles: list(row.shared) }] : [];
  }).sort((a, b) => b.terms.length - a.terms.length || b.memory.created_at_epoch - a.memory.created_at_epoch);
}

function judgedPairs(db: Database, id: number): Set<number> {
  const rows = db.query("SELECT other_id FROM memory_curation_log WHERE observation_id = ? AND action = 'not_replaced'").all(id) as Array<{ other_id: number | null }>;
  return new Set(rows.flatMap(row => row.other_id ?? []));
}

/** Later memories that say they replaced this one and that nobody has judged. Empty once its standing is settled. */
export function possibleSuccessors(db: Database, card: MemoryCard, keys = projectReadKeys(db, [card.project])): SuccessorEvidence[] {
  if (card.standing !== 'holds') return [];
  const judged = judgedPairs(db, card.id);
  return evidenceAgainst(card, sharingFiles(db, card, keys, 'later', true)).filter(item => !judged.has(item.memory.id)).slice(0, 3);
}

/** The neighbours that share the most telling files: a path three memories name says more than one that hundreds do. */
function neighbours(db: Database, rows: SharedRow[]): FileNeighbour[] {
  const uses = db.query('SELECT COUNT(*) AS n FROM observation_files WHERE path = ?');
  const weight = new Map<string, number>();
  const weigh = (path: string) => {
    if (!weight.has(path)) weight.set(path, 1 / Math.max(1, (uses.get(path) as { n: number }).n));
    return weight.get(path)!;
  };
  return rows.map((row, distance) => {
    const sharedFiles = list(row.shared);
    return { memory: toCard(row), sharedFiles, distance, score: sharedFiles.reduce((sum, path) => sum + weigh(path), 0) };
  }).sort((a, b) => b.score - a.score || a.distance - b.distance).slice(0, NEIGHBOURS)
    .sort((a, b) => a.memory.created_at_epoch - b.memory.created_at_epoch)
    .map(({ memory, sharedFiles }) => ({ memory, sharedFiles }));
}

export function memoryDossier(db: Database, id: number): MemoryDossier | null {
  const row = db.query(`SELECT ${CARD_COLUMNS}, o.subtitle, o.narrative, o.facts, o.concepts, o.files_read, o.files_modified,
      COALESCE(o.occurrence_count, 1) AS occurrences, o.generated_by_model AS model, o.prompt_number,
      s.id AS session_db_id, COALESCE(NULLIF(s.platform_source, ''), 'claude') AS platform, s.content_session_id,
      s.custom_title, s.user_prompt, s.started_at_epoch, s.cwd
    FROM observations o ${CARD_JOIN} LEFT JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id
    WHERE o.id = ?`).get(id) as (CardRow & {
      subtitle: string | null; narrative: string | null; facts: string | null; concepts: string | null; files_read: string | null;
      files_modified: string | null; occurrences: number; model: string | null; prompt_number: number | null; session_db_id: number | null;
      platform: string; content_session_id: string | null; custom_title: string | null; user_prompt: string | null;
      started_at_epoch: number | null; cwd: string | null;
    }) | null;
  if (!row) return null;
  const card = toCard(row);
  const keys = projectReadKeys(db, [card.project]);
  const prompt = row.session_db_id === null ? null : db.query(`SELECT prompt_text FROM user_prompts
    WHERE session_db_id = ? AND prompt_number <= ? ORDER BY prompt_number DESC LIMIT 1`)
    .get(row.session_db_id, row.prompt_number || 1) as { prompt_text: string } | null;
  const summary = db.query(`SELECT request FROM session_summaries WHERE memory_session_id =
    (SELECT memory_session_id FROM observations WHERE id = ?) AND TRIM(COALESCE(request, '')) <> '' ORDER BY created_at_epoch DESC LIMIT 1`)
    .get(id) as { request: string } | null;
  const promptText = stripMemoryTags(prompt?.prompt_text ?? row.user_prompt ?? '').trim();
  const replaced = db.query('SELECT observation_id AS id FROM memory_curation WHERE replaced_by = ? ORDER BY observation_id DESC').all(id) as Array<{ id: number }>;
  const { n: toolCalls } = db.query('SELECT COUNT(*) AS n FROM tool_uses WHERE observation_id = ?').get(id) as { n: number };
  return {
    memory: {
      ...card, subtitle: row.subtitle || null, narrative: row.narrative || null, facts: list(row.facts), concepts: list(row.concepts),
      files_read: list(row.files_read), files_modified: list(row.files_modified), occurrences: row.occurrences,
    },
    origin: {
      platform: row.platform, content_session_id: row.content_session_id, session_title: row.custom_title || summary?.request || null,
      started_at_epoch: row.started_at_epoch, prompt: promptText || null, folder: row.cwd, model: row.model, tool_calls: toolCalls,
    },
    replacedBy: card.replaced_by === null ? null : cardsByIds(db, [currentVersionOf(db, id)])[0] ?? null,
    replaces: cardsByIds(db, replaced.map(item => item.id)),
    possibleSuccessors: possibleSuccessors(db, card, keys),
    earlier: neighbours(db, sharingFiles(db, card, keys, 'earlier')),
    later: neighbours(db, sharingFiles(db, card, keys, 'later')),
    history: curationHistory(db, id),
  };
}

function cards(db: Database, keys: string[], where: string, order: string, limit: number): MemoryCard[] {
  const scope = projectScopeSql('o', keys, { includeMerged: true });
  return (db.query(`SELECT ${CARD_COLUMNS} FROM observations o ${CARD_JOIN} WHERE ${scope.sql} AND ${where} ORDER BY ${order} LIMIT ?`)
    .all(...scope.params, limit) as CardRow[]).map(toCard);
}

const NEWEST = 'o.created_at_epoch DESC, o.id DESC';

/** Decisions still marked as holding that later work claims to have replaced, newest claim first. */
export function pairsToReview(db: Database, keys: string[], limit: number): ProjectBrief['toReview'] {
  // Start from the later side: few memories say "replaced", while every decision has later work on its files.
  const scope = projectScopeSql('o', keys, { includeMerged: true });
  const claimants = db.query(`SELECT ${CARD_COLUMNS}, '[]' AS shared, o.subtitle, o.narrative, o.facts FROM observations o ${CARD_JOIN}
    WHERE ${scope.sql} AND ${MAY_CLAIM_SQL} ORDER BY ${NEWEST} LIMIT ${NEIGHBOUR_POOL}`).all(...scope.params) as SharedRow[];
  const olderScope = projectScopeSql('o', keys, { includeMerged: true });
  const olderDecisions = db.query(`SELECT ${CARD_COLUMNS}, json_group_array(f.path) AS shared FROM observation_files mine
      JOIN observation_files f ON f.path = mine.path JOIN observations o ON o.id = f.observation_id ${CARD_JOIN}
      WHERE mine.observation_id = ? AND (o.created_at_epoch, o.id) < (?, ?) AND ${olderScope.sql} AND ${DECISION_SQL} AND ${stillHoldsSql('o')}
      GROUP BY o.id ORDER BY ${NEWEST} LIMIT 50`);
  const pairs = new Map<number, ProjectBrief['toReview'][number]>();
  for (const later of claimants) {
    const claims = replacementClaims([later.title, later.subtitle, later.narrative, ...list(later.facts)]);
    if (claims.length === 0) continue;
    for (const older of olderDecisions.all(later.id, later.created_at_epoch, later.id, ...olderScope.params) as SharedRow[]) {
      if (pairs.has(older.id)) continue;
      const claim = claimAgainst(claims, later.title, older.title);
      if (!claim || judgedPairs(db, older.id).has(later.id)) continue;
      pairs.set(older.id, { old: toCard(older), evidence: { memory: toCard(later), sentence: claim.sentence, terms: claim.terms, sharedFiles: list(older.shared) } });
    }
    if (pairs.size >= limit) break;
  }
  return [...pairs.values()].slice(0, limit);
}

export function projectBrief(db: Database, project: string, decisionLimit = 12): ProjectBrief {
  const keys = projectReadKeys(db, [project]);
  const scope = projectScopeSql('o', keys, { includeMerged: true });
  const totals = db.query(`SELECT COUNT(*) AS memories, MIN(o.created_at_epoch) AS firstAt, MAX(o.created_at_epoch) AS lastAt,
      SUM(CASE WHEN ${DECISION_SQL} AND ${stillHoldsSql('o')} THEN 1 ELSE 0 END) AS decisionCount
    FROM observations o WHERE ${scope.sql}`).get(...scope.params) as { memories: number; firstAt: number | null; lastAt: number | null; decisionCount: number | null };
  const summaryScope = projectScopeSql('ss', keys, { includeMerged: true });
  const session = db.query(`SELECT COALESCE(NULLIF(s.platform_source, ''), 'claude') AS platform, s.content_session_id,
      COALESCE(NULLIF(s.custom_title, ''), NULLIF(ss.request, ''), 'Untitled session') AS title, NULLIF(TRIM(ss.completed), '') AS completed,
      NULLIF(TRIM(ss.next_steps), '') AS next_steps, ss.created_at_epoch
    FROM session_summaries ss JOIN sdk_sessions s ON s.memory_session_id = ss.memory_session_id
    WHERE ${summaryScope.sql} ORDER BY ss.created_at_epoch DESC, ss.id DESC LIMIT 1`).get(...summaryScope.params) as BriefSession | null;
  const replaced = cards(db, keys, "c.standing = 'replaced'", 'c.updated_at_epoch DESC, o.id DESC', 6);
  const by = new Map(cardsByIds(db, replaced.map(card => currentVersionOf(db, card.id))).map(card => [card.id, card]));
  return {
    project, memories: totals.memories, firstAt: totals.firstAt, lastAt: totals.lastAt, decisionCount: totals.decisionCount ?? 0,
    lastSession: session,
    pinned: cards(db, keys, 'c.pinned_at_epoch IS NOT NULL', 'c.pinned_at_epoch DESC, o.id DESC', 50),
    decisions: cards(db, keys, `${DECISION_SQL} AND ${stillHoldsSql('o')}`, NEWEST, decisionLimit),
    gotchas: cards(db, keys, `${GOTCHA_SQL} AND NOT ${DECISION_SQL} AND ${stillHoldsSql('o')}`, NEWEST, 6),
    replaced: replaced.map(old => ({ old, by: by.get(currentVersionOf(db, old.id)) ?? null })),
    toReview: pairsToReview(db, keys, 5),
  };
}

/** Marks rows that no longer hold, in place of leaving a reader to find out. Rows that hold come back as they are. */
export function markStanding<T extends { id: number }>(db: Database, rows: T[]): T[] {
  if (rows.length === 0 || !hasCurationTables(db)) return rows;
  const settled = new Map((db.query(`SELECT observation_id AS id, standing, replaced_by FROM memory_curation
    WHERE standing <> 'holds' AND observation_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(rows.map(row => row.id))) as Array<{
      id: number; standing: Exclude<MemoryStanding, 'holds'>; replaced_by: number | null;
    }>).map(row => [row.id, row]));
  return rows.map(row => {
    const state = settled.get(row.id);
    return state ? { ...row, standing: state.standing, ...(state.replaced_by ? { replaced_by: currentVersionOf(db, row.id) } : {}) } : row;
  });
}

/** Ranked ids with the memory that now holds in front of the one it replaced. */
export function currentFirst(db: Database, rankedIds: readonly number[]): { order: number[]; answersFor: Map<number, number> } {
  const order: number[] = [];
  const answersFor = new Map<number, number>();
  for (const card of cardsByIds(db, rankedIds)) {
    if (card.standing === 'replaced' && card.replaced_by !== null) {
      const current = currentVersionOf(db, card.id);
      if (current !== card.id) {
        if (!order.includes(current)) order.push(current);
        if (!answersFor.has(current)) answersFor.set(current, card.id);
      }
    }
    if (!order.includes(card.id)) order.push(card.id);
  }
  return { order, answersFor };
}

/** Turn ranked ids into rows, with the memory that now holds in front of the one it replaced. */
export function withCurrentVersions(db: Database, rankedIds: readonly number[]): RecallRow[] {
  const { order, answersFor } = currentFirst(db, rankedIds);
  const text = new Map((db.query('SELECT id, subtitle, narrative, facts FROM observations WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(order)) as Array<{ id: number; subtitle: string | null; narrative: string | null; facts: string | null }>).map(row => [row.id, row]));
  return cardsByIds(db, order).map(card => {
    const row = text.get(card.id);
    return { ...card, subtitle: row?.subtitle || null, excerpt: excerpt(row?.narrative || list(row?.facts ?? null).join(' ')), answersFor: answersFor.get(card.id) ?? null };
  });
}

/** Memories that name a file, for a query that is a path or a file name. Newest first. */
export function memoriesNamingFile(db: Database, query: string, projects: string[], limit: number): number[] {
  const path = query.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (/\s/.test(path) || !/^[^*?]+\.[A-Za-z0-9]{1,8}$/.test(path)) return [];
  const scope = projects.length ? projectScopeSql('o', projects, { includeMerged: true }) : { sql: '1', params: [] };
  // An exact path is an index seek; a bare name or the end of a path has to look at the stored paths.
  const read = (where: string, value: string) => (db.query(`SELECT DISTINCT o.id, o.created_at_epoch FROM observation_files f
    JOIN observations o ON o.id = f.observation_id WHERE ${where} AND ${scope.sql} ORDER BY ${NEWEST} LIMIT ?`)
    .all(value, ...scope.params, limit) as Array<{ id: number }>).map(row => row.id);
  const exact = read('f.path = ?', path);
  return exact.length ? exact : read("f.path LIKE ? ESCAPE '\\'", `%/${path.replace(/[\\%_]/g, '\\$&')}`);
}
