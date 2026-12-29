// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LATEST_SCHEMA_VERSION } from '../../src/services/sqlite/connection.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { applyCuration, cardsByIds, curationHistory, currentVersionOf, hasCurationTables } from '../../src/services/memory/standing/curation-store.js';
import { memoriesNamingFile, memoryDossier, possibleSuccessors, projectBrief, withCurrentVersions } from '../../src/services/memory/standing/lineage.js';
import { claimAgainst, replacementClaims } from '../../src/services/memory/standing/successors.js';
import { seedHistory, STORY } from '../evals/memory-recall/history.js';

let store: SessionStore;
let id: (key: string) => number;
beforeEach(() => {
  store = new SessionStore(':memory:');
  const seeded = seedHistory(store, { filler: 200 });
  id = key => seeded.idByKey.get(key)!;
});
afterEach(() => store.close());

const card = (key: string) => cardsByIds(store.db, [id(key)])[0];

describe('curation store', () => {
  it('replaces, follows the chain to its end and restores, with one log line a change', () => {
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    applyCuration(store.db, { ids: [id('sessions-postgres')], action: 'replace', otherId: id('rate-limit') });
    expect(card('sessions-redis')).toMatchObject({ standing: 'replaced', replaced_by: id('sessions-postgres') });
    expect(currentVersionOf(store.db, id('sessions-redis'))).toBe(id('rate-limit'));
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'restore' });
    expect(card('sessions-redis')).toMatchObject({ standing: 'holds', replaced_by: null });
    expect(curationHistory(store.db, id('sessions-redis')).map(entry => entry.action)).toEqual(['restore', 'replace']);
  });

  it('refuses a loop, a self-replacement, an unknown memory and a missing successor, and changes nothing', () => {
    const [a, b] = [id('sessions-redis'), id('sessions-postgres')];
    applyCuration(store.db, { ids: [a], action: 'replace', otherId: b });
    expect(() => applyCuration(store.db, { ids: [b], action: 'replace', otherId: a })).toThrow('was itself replaced');
    expect(() => applyCuration(store.db, { ids: [a], action: 'replace', otherId: a })).toThrow('itself');
    expect(() => applyCuration(store.db, { ids: [a], action: 'replace' })).toThrow('needs the other');
    expect(() => applyCuration(store.db, { ids: [id('rate-limit'), 999_999], action: 'retire' })).toThrow('#999999 not found');
    expect(card('rate-limit').standing).toBe('holds');
    expect(card('sessions-postgres').standing).toBe('holds');
  });

  it('refuses a loop through the middle of a chain', () => {
    const [a, b, c] = [id('sessions-redis'), id('sessions-postgres'), id('rate-limit')];
    applyCuration(store.db, { ids: [a], action: 'replace', otherId: b });
    applyCuration(store.db, { ids: [b], action: 'replace', otherId: c });
    expect(() => applyCuration(store.db, { ids: [b], action: 'replace', otherId: a })).toThrow(`was itself replaced by #${b}`);
    expect(currentVersionOf(store.db, a)).toBe(c);
  });

  it('moves a pin to the version that replaces the memory and drops it when the memory is retired', () => {
    applyCuration(store.db, { ids: [id('sessions-redis'), id('rate-limit')], action: 'pin' });
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    applyCuration(store.db, { ids: [id('rate-limit')], action: 'retire' });
    expect([card('sessions-redis').pinned, card('sessions-postgres').pinned, card('rate-limit').pinned]).toEqual([false, true, false]);
  });

  it('survives the deletion of either memory', () => {
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    store.db.run('DELETE FROM observations WHERE id = ?', [id('sessions-postgres')]);
    expect(card('sessions-redis')).toMatchObject({ standing: 'replaced', replaced_by: null });
    store.db.run('DELETE FROM observations WHERE id = ?', [id('sessions-redis')]);
    expect(store.db.query('SELECT COUNT(*) AS n FROM memory_curation').get()).toEqual({ n: 0 });
    expect(store.db.query('SELECT COUNT(*) AS n FROM memory_curation_log').get()).toEqual({ n: 0 });
  });

  it('is added to an existing database without raising the schema version, and keeps its marks on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'standing-'));
    try {
      const path = join(dir, 'claude-mem.db');
      new SessionStore(path).close();
      const old = new Database(path);
      old.run('DROP TABLE memory_curation');
      old.run('DROP TABLE memory_curation_log');
      expect(hasCurationTables(old)).toBe(false);
      old.close();
      const reopened = new SessionStore(path);
      const seeded = seedHistory(reopened, { filler: 0 });
      applyCuration(reopened.db, { ids: [seeded.idByKey.get('idempotency')!], action: 'pin' });
      reopened.close();
      const again = new SessionStore(path);
      expect(cardsByIds(again.db, [seeded.idByKey.get('idempotency')!])[0].pinned).toBe(true);
      expect(again.db.query('PRAGMA user_version').get()).toEqual({ user_version: LATEST_SCHEMA_VERSION });
      again.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('finding what replaced a memory', () => {
  it('finds every replaced decision of the history and proposes no other decision', () => {
    const proposed = STORY.filter(row => row.type === 'decision' || row.type === 'refactor').flatMap(row =>
      possibleSuccessors(store.db, card(row.key)).map(item => [row.key, STORY.find(other => id(other.key) === item.memory.id)?.key]));
    const truth = STORY.flatMap(row => (row.replaces ? [[row.replaces, row.key]] : []));
    expect(proposed.sort()).toEqual(truth.sort());
  });

  it('shows the sentence, stops proposing a judged pair and stops once the standing is settled', () => {
    const [found] = possibleSuccessors(store.db, card('sessions-redis'));
    expect(found).toMatchObject({ sentence: 'Session storage moved from Redis to a Postgres sessions table', terms: ['redis'] });
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'not_replaced', otherId: id('sessions-postgres') });
    expect(possibleSuccessors(store.db, card('sessions-redis'))).toEqual([]);
    applyCuration(store.db, { ids: [id('queue-bull')], action: 'retire' });
    expect(possibleSuccessors(store.db, card('queue-bull'))).toEqual([]);
  });

  const cases: Array<[string, string, string, boolean]> = [
    ['Switched from Jest to node:test', '', 'Unit tests use Jest', true],
    ['Webhook retries use a queue', 'The cron job was removed.', 'A cron job retries webhooks', true],
    ['Dropped the GraphQL gateway', '', 'Clients reach the API through a GraphQL gateway', true],
    ['Prisma is no longer used', '', 'Prisma generates the database client', true],
    // Work on the same subject that replaces something else, or nothing.
    ['Session lookups are cached for 30 seconds', 'The cache replaces a query on every request.', 'Session storage uses Redis', false],
    ['Removed an unused import from the Redis client', '', 'Session storage uses Redis', false],
    ['Redis client reads its password from the vault', 'Moved from an environment variable.', 'Session storage uses Redis', false],
    ['Session timeout raised to 24 hours', '', 'Session storage uses Redis', false],
  ];
  for (const [title, narrative, older, expected] of cases) {
    it(`${expected ? 'reads' : 'does not read'} "${title}" as replacing "${older}"`, () => {
      expect(claimAgainst(replacementClaims([title, narrative]), title, older) !== null).toBe(expected);
    });
  }
});

describe('dossier, brief and recall order', () => {
  it('answers what a developer asks of an old decision', () => {
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    const dossier = memoryDossier(store.db, id('sessions-redis'))!;
    expect(dossier.memory.narrative).toContain('JWTs were rejected');
    expect(dossier.memory.files_modified).toContain('src/auth/session-store.ts');
    expect(dossier.origin).toMatchObject({ content_session_id: 'ledger-api-day-172', platform: 'claude' });
    expect(dossier.origin.prompt).toContain('Work on ledger-api');
    expect(dossier.replacedBy?.id).toBe(id('sessions-postgres'));
    expect(dossier.later.map(item => item.memory.id)).toContain(id('sessions-evicted'));
    expect(memoryDossier(store.db, id('sessions-postgres'))!.replaces.map(item => item.id)).toEqual([id('sessions-redis')]);
    expect(memoryDossier(store.db, 999_999)).toBeNull();
  });

  it('keeps similar repositories apart', () => {
    const dossier = memoryDossier(store.db, id('web-sessions'))!;
    expect([...dossier.earlier, ...dossier.later].every(item => item.memory.project === 'ledger-web')).toBe(true);
    const brief = projectBrief(store.db, 'ledger-web');
    expect([...brief.decisions, ...brief.gotchas].every(item => item.project === 'ledger-web')).toBe(true);
    expect(brief.toReview.map(pair => pair.old.id)).toEqual([id('web-state-redux')]);
  });

  it('briefs a project: decisions that hold, the pairs to judge, then what was replaced', () => {
    const before = projectBrief(store.db, 'ledger-api');
    expect(before.toReview.map(pair => pair.old.id).sort()).toEqual([id('sessions-redis'), id('queue-bull')].sort());
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    const after = projectBrief(store.db, 'ledger-api');
    expect(after.decisionCount).toBe(before.decisionCount - 1);
    expect(after.decisions.map(item => item.id)).not.toContain(id('sessions-redis'));
    expect(after.replaced[0]).toMatchObject({ old: { id: id('sessions-redis') }, by: { id: id('sessions-postgres') } });
    expect(projectBrief(store.db, 'no-such-project')).toMatchObject({ memories: 0, decisions: [], lastSession: null });
  });

  it('puts the memory that holds in front of the one it replaced', () => {
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    const rows = withCurrentVersions(store.db, [id('rate-limit'), id('sessions-redis')]);
    expect(rows.map(row => row.id)).toEqual([id('rate-limit'), id('sessions-postgres'), id('sessions-redis')]);
    expect(rows[1].answersFor).toBe(id('sessions-redis'));
  });

  it('finds memories by a file path or file name, and treats other text as text', () => {
    expect(memoriesNamingFile(store.db, 'src/statements/window.ts', ['ledger-api'], 5)).toEqual([id('timezone-gotcha')]);
    expect(memoriesNamingFile(store.db, 'window.ts', ['ledger-api'], 5)).toEqual([id('timezone-gotcha')]);
    expect(memoriesNamingFile(store.db, 'window.ts', ['ledger-web'], 5)).toEqual([]);
    expect(memoriesNamingFile(store.db, 'why window.ts', [], 5)).toEqual([]);
    expect(memoriesNamingFile(store.db, '%.ts', [], 5)).toEqual([]);
  });
});
