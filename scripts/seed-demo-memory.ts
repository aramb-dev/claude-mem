// SPDX-License-Identifier: Apache-2.0

/**
 * Loads the invented history of tests/evals/memory-recall into a NEW data directory, to look at the viewer without
 * touching real memory: `bun scripts/seed-demo-memory.ts <empty directory> [ordinary rows, 600 by default]`.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

const [directory, rows = '600'] = process.argv.slice(2);
if (!directory) {
  console.error('usage: bun scripts/seed-demo-memory.ts <empty directory> [ordinary rows]');
  process.exit(2);
}
const target = resolve(directory);
if (existsSync(target) && readdirSync(target).length > 0) {
  console.error(`${target} is not empty. Give a new directory: this script never writes over saved memory.`);
  process.exit(1);
}
mkdirSync(target, { recursive: true });
// Before the imports below: the paths module reads this once.
process.env.CLAUDE_MEM_DATA_DIR = target;
const { SessionStore } = await import('../src/services/sqlite/SessionStore.js');
const { seedHistory } = await import('../tests/evals/memory-recall/history.js');
const store = new SessionStore(join(target, 'claude-mem.db'), { syncOpsEnabled: false });
const { idByKey } = seedHistory(store, { filler: Number(rows) });
store.close();
writeFileSync(join(target, 'settings.json'), JSON.stringify({
  CLAUDE_MEM_WORKER_PORT: '37999', CLAUDE_MEM_CHROMA_ENABLED: 'false', CLAUDE_MEM_OBSERVER_ENABLED: 'false',
}, null, 2));
console.log(`${idByKey.size} memories in ${target}\nStart it with: CLAUDE_MEM_DATA_DIR=${target} bun plugin/scripts/worker-service.cjs start`);
