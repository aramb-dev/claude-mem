// SPDX-License-Identifier: Apache-2.0

/**
 * Times what Recall and SessionStart read from a large memory: `bun scripts/bench-memory-recall.ts [rows, 50000 by default]`.
 * The history is invented (tests/evals/memory-recall/history.ts), in a temporary directory that is removed at the end.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ModeManager } from '../src/services/domain/ModeManager.js';
import { loadContextConfig } from '../src/services/context/ContextConfigLoader.js';
import { queryStanding } from '../src/services/context/StandingSection.js';
import { memoryDossier, projectBrief } from '../src/services/memory/standing/lineage.js';
import { SessionSearch } from '../src/services/sqlite/SessionSearch.js';
import { SessionStore } from '../src/services/sqlite/SessionStore.js';
import { FormattingService } from '../src/services/worker/FormattingService.js';
import { SearchManager } from '../src/services/worker/SearchManager.js';
import { TimelineService } from '../src/services/worker/TimelineService.js';
import { seedHistory } from '../tests/evals/memory-recall/history.js';

const rows = Number(process.argv[2] ?? 50_000);
const RUNS = 25;
const directory = mkdtempSync(join(tmpdir(), 'claude-mem-bench-'));
try {
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(join(directory, 'bench.db'), { syncOpsEnabled: false });
  const { idByKey } = seedHistory(store, { filler: rows });
  const search = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
  const config = loadContextConfig();
  const decision = idByKey.get('sessions-redis')!;
  const reads: Record<string, () => unknown> = {
    'question in one project': () => search.search({ query: 'why did we choose redis for sessions', project: 'ledger-api', type: 'observations', format: 'json', limit: 40 }),
    'question in all projects': () => search.search({ query: 'why did we choose redis for sessions', type: 'observations', format: 'json', limit: 40 }),
    'project brief': () => projectBrief(store.db, 'ledger-api'),
    'one memory in full': () => memoryDossier(store.db, decision),
    'still holds (SessionStart)': () => queryStanding(store.db, ['ledger-api'], config, []),
  };
  console.log(`${rows} rows, ${RUNS} runs each, milliseconds`);
  for (const [name, read] of Object.entries(reads)) {
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) { const start = performance.now(); await read(); times.push(performance.now() - start); }
    times.sort((a, b) => a - b);
    console.log(`${name.padEnd(28)} median ${times[RUNS >> 1].toFixed(1).padStart(7)}   worst ${times[RUNS - 1].toFixed(1).padStart(7)}`);
  }
  store.close();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
