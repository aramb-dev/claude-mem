// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { renderContextFromRows } from '../../src/services/context/ContextBuilder.js';
import { CONTEXT_OUTPUT_LIMIT } from '../../src/services/context/ContextBudget.js';
import { queryObservationsMulti } from '../../src/services/context/ObservationCompiler.js';
import { queryStanding } from '../../src/services/context/StandingSection.js';
import type { ContextConfig } from '../../src/services/context/types.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';
import { applyCuration } from '../../src/services/memory/standing/curation-store.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { seedHistory } from '../evals/memory-recall/history.js';

let store: SessionStore;
let id: (key: string) => number;
let config: ContextConfig;
beforeAll(() => ModeManager.getInstance().loadMode('code'));
beforeEach(() => {
  store = new SessionStore(':memory:');
  const seeded = seedHistory(store, { filler: 900 });
  id = key => seeded.idByKey.get(key)!;
  const mode = ModeManager.getInstance().getActiveMode();
  config = {
    totalObservationCount: 50, fullObservationCount: 0, sessionCount: 0, standingCount: 5, showReadTokens: false, showWorkTokens: false,
    observationTypes: new Set(mode.observation_types.map(type => type.id)), observationConcepts: new Set(mode.observation_concepts.map(concept => concept.id)),
    fullObservationField: 'narrative', showLastSummary: false, showLastMessage: false, mainAgentOnly: true,
  };
});
afterEach(() => store.close());

const timeline = () => queryObservationsMulti(store, ['ledger-api'], config, undefined, true);
const standing = () => queryStanding(store.db, ['ledger-api'], config, timeline());
const render = (forHuman = false, reserveChars = 0) => renderContextFromRows({ observations: timeline(), summaries: [], standing: standing() },
  { includeHealthWarning: false, reserveChars }, forHuman, { config, cwd: '/nowhere' }).text;

describe('the "Still holds" section', () => {
  it('brings decisions the timeline has lost, above a timeline that still ends the block', () => {
    const text = render();
    const section = text.slice(text.indexOf('### Still holds'), text.indexOf('\n\n', text.indexOf('### Still holds')));
    expect(section.split('\n')).toHaveLength(6);
    expect(section).not.toContain('Updated the');
    expect(text.trimEnd().split('\n').pop()).toContain(String(timeline()[0].id));
    expect(render(true)).toContain('Still holds');
  });

  it('leaves out replaced and retired memories, from the section and from the timeline', () => {
    config.standingCount = 20;
    applyCuration(store.db, { ids: [id('sessions-redis')], action: 'replace', otherId: id('sessions-postgres') });
    const newest = timeline()[0].id;
    applyCuration(store.db, { ids: [newest], action: 'retire' });
    expect(standing().map(item => item.memory.id)).toContain(id('sessions-postgres'));
    expect(standing().map(item => item.memory.id)).not.toContain(id('sessions-redis'));
    expect(timeline().map(row => row.id)).not.toContain(newest);
  });

  it('warns about a decision that later work may have replaced', () => {
    config.standingCount = 20;
    expect(standing().find(item => item.memory.id === id('queue-bull'))?.mayBeReplacedBy).toBe(id('queue-pg'));
    expect(render()).toContain(`(check #${id('queue-pg')}: it may replace this)`);
  });

  it('always brings a pinned memory, whatever its type or concepts, and never another project\'s', () => {
    applyCuration(store.db, { ids: [id('timezone-gotcha'), id('web-money')], action: 'pin' });
    config.standingCount = 1;
    const found = standing().map(item => item.memory.id);
    expect(found[0]).toBe(id('timezone-gotcha'));
    expect(found).toHaveLength(2);
    expect(found).not.toContain(id('web-money'));
  });

  it('stands alone when the timeline and the summaries are empty', () => {
    applyCuration(store.db, { ids: [id('timezone-gotcha')], action: 'pin' });
    for (const forHuman of [false, true]) {
      const alone = (items: ReturnType<typeof standing>) => renderContextFromRows({ observations: [], summaries: [], standing: items },
        { includeHealthWarning: false }, forHuman, { config, cwd: '/nowhere' }).text;
      expect(alone(standing())).toContain(`${id('timezone-gotcha')} `);
      expect(alone(standing())).not.toContain('No previous sessions');
      expect(alone([])).toContain('revious sessions');
    }
  });

  it('stays inside the delivery limit and is off at 0', () => {
    expect(render(false, CONTEXT_OUTPUT_LIMIT - 1500).length).toBeLessThanOrEqual(1500);
    config.standingCount = 0;
    expect(render()).not.toContain('Still holds');
    expect(queryObservationsMulti(store, ['ledger-api'], config)).toHaveLength(50);
  });
});
