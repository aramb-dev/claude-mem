// SPDX-License-Identifier: Apache-2.0

/**
 * "Still holds": the decisions a new session should know about although they are older than its timeline. The timeline is
 * the newest N observations, so in an active project a decision leaves it within days and a new session can only
 * contradict what it never saw. Pinned memories always come; the rest of the room goes to decisions about the files
 * recent work touched. Replaced and retired memories never appear.
 */
import type { Database } from 'bun:sqlite';
import { MAX_PINNED_IN_CONTEXT, type MemoryCard } from '../../ui/memory-standing.js';
import { mainAgentRowSql } from '../../shared/subagent-predicate.js';
import { ModeManager } from '../domain/ModeManager.js';
import { CARD_COLUMNS, CARD_JOIN, stillHoldsSql, toCard, type CardRow } from '../memory/standing/curation-store.js';
import { DECISION_SQL, possibleSuccessors } from '../memory/standing/lineage.js';
import { projectScopeSql } from '../sqlite/project-read-keys.js';
import type { ContextConfig, LocalObservation } from './types.js';
import { colors } from './types.js';

/** Decisions compared for the free places: the newest ones, so a very long history costs the same as a long one. */
const DECISION_POOL = 200;
/** Titles run to about 320 characters; the section must stay small beside a 10,000 character limit. */
const TITLE_CHARS = 200;

export interface StandingItem { memory: MemoryCard; mayBeReplacedBy: number | null }

function paths(json: string | null): string[] {
  try {
    const value: unknown = JSON.parse(json || '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

/** Needs the curation tables: hasCurationTables is the caller's to ask, once a build. */
export function queryStanding(
  db: Database, projects: string[], config: ContextConfig, timeline: readonly LocalObservation[], platformSource?: string,
): StandingItem[] {
  const room = config.standingCount ?? 0;
  if (room === 0 || projects.length === 0) return [];
  const scope = projectScopeSql('o', projects, { includeMerged: true });
  const read = (sql: string, params: Array<string | number | null>) => {
    const statement = db.prepare(sql);
    try { return statement.all(...params) as CardRow[]; } finally { statement.finalize(); }
  };

  const pinned = read(`SELECT ${CARD_COLUMNS} FROM memory_curation c JOIN observations o ON o.id = c.observation_id
    WHERE c.pinned_at_epoch IS NOT NULL AND c.standing = 'holds' AND ${scope.sql}
    ORDER BY c.pinned_at_epoch DESC, o.id DESC LIMIT ${MAX_PINNED_IN_CONTEXT}`, scope.params);

  const shown = new Set([...timeline.map(row => row.id), ...pinned.map(row => row.id)]);
  const types = [...config.observationTypes];
  const decisions = read(`SELECT ${CARD_COLUMNS}, o.files_modified, o.files_read FROM observations o ${CARD_JOIN}
    LEFT JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id
    WHERE ${scope.sql} AND ${DECISION_SQL} AND ${stillHoldsSql('o')} AND o.type IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR s.platform_source = ?) ${config.mainAgentOnly ? `AND ${mainAgentRowSql('o')}` : ''}
    ORDER BY o.created_at_epoch DESC, o.id DESC LIMIT ${DECISION_POOL}`,
  [...scope.params, JSON.stringify(types), platformSource ?? null, platformSource ?? null]) as Array<CardRow & { files_modified: string | null; files_read: string | null }>;

  const touched = new Set(timeline.flatMap(row => [...paths(row.files_modified), ...paths(row.files_read)]));
  const chosen = decisions.filter(row => !shown.has(row.id))
    .map(row => ({ row, touches: paths(row.files_modified).some(path => touched.has(path)) ? 1 : 0 }))
    // Sort is stable, so each group stays newest first.
    .sort((a, b) => b.touches - a.touches).slice(0, room).map(item => item.row);

  return [...pinned, ...chosen].map(toCard)
    .map(memory => ({ memory, mayBeReplacedBy: memory.pinned ? null : possibleSuccessors(db, memory, projects)[0]?.memory.id ?? null }));
}

function dateOf(epoch: number): string {
  const date = new Date(epoch);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Rows read like the timeline's, with a date where it has a time. Empty when there is nothing to say. */
export function renderStanding(items: readonly StandingItem[], config: ContextConfig, forHuman: boolean): string[] {
  if (items.length === 0 || !config.standingCount) return [];
  const heading = '### Still holds (older decisions and pinned memories)';
  const rows = items.map(({ memory, mayBeReplacedBy }) => {
    const flat = memory.title.replace(/\s+/g, ' ');
    const title = flat.length > TITLE_CHARS ? `${flat.slice(0, TITLE_CHARS - 1)}…` : flat;
    const doubt = mayBeReplacedBy ? ` (check #${mayBeReplacedBy}: it may replace this)` : '';
    return `${memory.id} ${dateOf(memory.created_at_epoch)} ${memory.pinned ? '📌' : ModeManager.getInstance().getTypeIcon(memory.type)} ${title}${doubt}`;
  });
  return forHuman
    ? [`${colors.bright}${colors.cyan}${heading.slice(4)}${colors.reset}`, ...rows, '']
    : [heading, ...rows, ''];
}
