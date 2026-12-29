// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { onContextInvalidation } from '../../src/shared/context-invalidation.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';
import { SessionSearch } from '../../src/services/sqlite/SessionSearch.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import type { DatabaseManager } from '../../src/services/worker/DatabaseManager.js';
import { FormattingService } from '../../src/services/worker/FormattingService.js';
import { applyCuration } from '../../src/services/memory/standing/curation-store.js';
import { SearchManager } from '../../src/services/worker/SearchManager.js';
import { TimelineService } from '../../src/services/worker/TimelineService.js';
import { StandingRoutes } from '../../src/services/worker/http/routes/StandingRoutes.js';
import { seedHistory } from '../evals/memory-recall/history.js';

let store: SessionStore;
let search: SearchManager;
let server: Server;
let base: string;
let id: (key: string) => number;

beforeAll(async () => {
  ModeManager.getInstance().loadMode('code');
  const app = express();
  app.use(express.json());
  const db = {
    getSessionStore: () => store, getConnection: () => store.db, getCloudSync: () => null, getChromaSync: () => null,
  } as unknown as DatabaseManager;
  new StandingRoutes(db, { search: (args: unknown) => search.search(args) } as SearchManager).setupRoutes(app);
  server = await new Promise<Server>(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => {
  store = new SessionStore(':memory:');
  const seeded = seedHistory(store, { filler: 300 });
  id = key => seeded.idByKey.get(key)!;
  search = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
});

const get = async (path: string) => { const response = await fetch(base + path); return { status: response.status, body: await response.json() as any }; };
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const ids = (body: any): number[] => body.results.map((row: { id: number }) => row.id);

describe('GET /api/memory/recall', () => {
  it('finds a decision, and follows it to the one that holds after a person confirms the replacement', async () => {
    const path = `/api/memory/recall?project=ledger-api&q=${encodeURIComponent('why did we choose redis for sessions')}`;
    expect(ids((await get(path)).body)).toContain(id('sessions-redis'));
    await post('/api/memory/curation', { ids: [id('sessions-redis')], action: 'replace', other_id: id('sessions-postgres') });
    const { body } = await get(path);
    expect(ids(body).indexOf(id('sessions-postgres'))).toBeLessThan(ids(body).indexOf(id('sessions-redis')));
    expect(ids((await get(`${path}&standing=replaced`)).body)).toEqual([id('sessions-redis')]);
  });
  it('finds memories by file, keeps the project and refuses a bad request', async () => {
    expect(ids((await get('/api/memory/recall?project=ledger-api&q=src/statements/window.ts')).body)[0]).toBe(id('timezone-gotcha'));
    const web = await get('/api/memory/recall?project=ledger-web&q=session');
    expect(web.body.results.every((row: { project: string }) => row.project === 'ledger-web')).toBe(true);
    expect((await get('/api/memory/recall?q=%20')).status).toBe(400);
    expect((await get('/api/memory/recall?q=x&standing=maybe')).status).toBe(400);
  });
});

describe('curation writes', () => {
  it('announces a removal, so no cached startup block keeps a retired memory', async () => {
    const seen: Array<{ reason: string; kind: string }> = [];
    const stop = onContextInvalidation(change => seen.push({ reason: change.reason, kind: change.kind }));
    try { expect((await post('/api/memory/curation', { ids: [id('rate-limit')], action: 'retire' })).status).toBe(200); }
    finally { stop(); }
    expect(seen).toEqual([{ reason: 'curate-memory', kind: 'removal' }]);
  });
  it('refuses another localhost page, an unknown action and an unknown memory', async () => {
    const foreign = { origin: 'http://localhost:5999' };
    expect((await post('/api/memory/curation', { ids: [1], action: 'retire' }, foreign)).status).toBe(403);
    expect((await post(`/api/memory/${id('rate-limit')}/correct`, { title: 'a', text: 'b' }, foreign)).status).toBe(403);
    expect((await post('/api/memory/curation', { ids: [1], action: 'correct', other_id: 2 })).status).toBe(400);
    expect((await post('/api/memory/curation', { ids: [999_999], action: 'pin' })).status).toBe(404);
  });
  it('corrects by adding a version: type, concepts and files carry over and the old text stays', async () => {
    const old = id('rate-limit');
    const { status, body } = await post(`/api/memory/${old}/correct`, { title: 'Rate limiting is per tenant', text: 'Keys share one tenant budget.', facts: ['600 a minute'] });
    expect(status).toBe(200);
    expect(body.memory).toMatchObject({ type: 'feature', project: 'ledger-api', standing: 'holds' });
    const dossier = (await get(`/api/memory/${body.memory.id}/dossier`)).body;
    expect(dossier.memory).toMatchObject({ files_modified: ['src/http/rate-limit.ts'], concepts: ['what-changed', 'trade-off'], facts: ['600 a minute'] });
    expect(dossier.replaces.map((row: { id: number }) => row.id)).toEqual([old]);
    const before = (await get(`/api/memory/${old}/dossier`)).body;
    expect(before.memory.narrative).toContain('punished customers behind one NAT');
    expect(before.history[0]).toMatchObject({ action: 'correct', other: { id: body.memory.id } });
    expect((await post('/api/memory/999999/correct', { title: 'a', text: 'b' })).status).toBe(404);
  });
});

describe('what an agent sees', () => {
  it('names the replacement in the search index, and adds nothing to a filtered search', async () => {
    await post('/api/memory/curation', { ids: [id('queue-bull')], action: 'replace', other_id: id('queue-pg') });
    const text = (await search.search({ query: 'BullMQ', project: 'ledger-api' })).content[0].text as string;
    expect(text).toContain(`Background jobs run on BullMQ [replaced by #${id('queue-pg')}]`);
    const filtered = await search.search({ query: 'delayed jobs rate limits', project: 'ledger-api', obs_type: 'decision', format: 'json' });
    expect(filtered.observations.every((row: { type: string }) => row.type === 'decision')).toBe(true);
  });

  it('gives every match once across pages when a replacement is moved up', async () => {
    const query = 'jobs';
    const found = async (page: object): Promise<number[]> => (await search.search({ query, project: 'ledger-api', type: 'observations', format: 'json', ...page }))
      .observations.map((row: { id: number }) => row.id);
    const ranking = await found({ limit: 40 });
    expect(ranking.length).toBeGreaterThan(2);
    // The first match is replaced by the last, and by one the words do not find at all.
    for (const current of [ranking.at(-1)!, id('timezone-gotcha')]) {
      applyCuration(store.db, { ids: [ranking[0]], action: 'replace', otherId: current });
      const whole = await found({ limit: 41 });
      expect(whole.slice(0, 2)).toEqual([current, ranking[0]]);
      expect(new Set(whole)).toEqual(new Set([current, ...ranking]));
      for (const limit of [1, 2, 3]) {
        const paged: number[] = [];
        for (let offset = 0; offset < whole.length; offset += limit) paged.push(...await found({ limit, offset }));
        expect(paged).toEqual(whole);
      }
    }
  });

  it('marks a retired memory in a search without words, in keyword fallback and by type, and not in an export', async () => {
    applyCuration(store.db, { ids: [id('queue-bull')], action: 'retire' });
    const broken = { queryChroma: async () => { throw new Error('chroma is down'); } };
    const fallback = new SearchManager(new SessionSearch(store.db), store, broken as never, new FormattingService(), new TimelineService());
    const standingOf = async (manager: SearchManager, args: object) => (await manager.search({ project: 'ledger-api', type: 'observations', format: 'json', limit: 400, ...args }))
      .observations.find((row: { id: number }) => row.id === id('queue-bull'));
    expect((await standingOf(search, { obs_type: 'decision' })).standing).toBe('retired');
    expect((await standingOf(fallback, { query: 'BullMQ' })).standing).toBe('retired');
    expect((await search.searchObservations({ query: 'BullMQ', project: 'ledger-api' })).content[0].text).toContain('[no longer true');
    expect(await standingOf(search, { query: 'BullMQ', format: 'export' })).not.toHaveProperty('standing');
  });
});
