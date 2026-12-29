// SPDX-License-Identifier: Apache-2.0

/**
 * Measures three things over the invented history: `bun tests/evals/memory-recall/run.ts [--json]`.
 *
 * 1. Recall: the keyword index alone, against the search every surface uses (file names, and the memory that holds in
 *    front of the one it replaced). Embeddings are left out, so a run is exact, offline and free. It measures what an
 *    install gets while Chroma is off, starting or broken, and the keyword half of the fused order otherwise.
 * 2. Currency: for a question about something that changed, whether the first answer is the one that holds.
 * 3. Startup: how many of the decisions that hold reach the block a new session starts with.
 *
 * The replaced pairs are the history's own truth, applied as a person confirming each proposal would.
 */
import { ModeManager } from '../../../src/services/domain/ModeManager.js';
import { hasCurationTables, applyCuration } from '../../../src/services/memory/standing/curation-store.js';
import { queryObservationsMulti } from '../../../src/services/context/ObservationCompiler.js';
import { queryStanding } from '../../../src/services/context/StandingSection.js';
import type { ContextConfig } from '../../../src/services/context/types.js';
import { SessionStore } from '../../../src/services/sqlite/SessionStore.js';
import { SessionSearch } from '../../../src/services/sqlite/SessionSearch.js';
import { FormattingService } from '../../../src/services/worker/FormattingService.js';
import { SearchManager } from '../../../src/services/worker/SearchManager.js';
import { TimelineService } from '../../../src/services/worker/TimelineService.js';
import { QUESTIONS, seedHistory, STORY, type RecallQuestion } from './history.js';

export interface RecallScore { hitAt1: number; hitAt5: number; mrr: number; perQuestion: Array<{ question: string; kind: RecallQuestion['kind']; rank: number | null }> }

/** `ranked` holds, for each question, memory ids best first. */
export function scoreRecall(ranked: number[][], keyById: Map<number, string>): RecallScore {
  const perQuestion = QUESTIONS.map((question, at) => {
    const index = ranked[at].findIndex(id => question.expected.includes(keyById.get(id) ?? ''));
    return { question: question.question, kind: question.kind, rank: index < 0 ? null : index + 1 };
  });
  const share = (test: (rank: number) => boolean) => perQuestion.filter(row => row.rank !== null && test(row.rank)).length / perQuestion.length;
  return {
    hitAt1: share(rank => rank === 1),
    hitAt5: share(rank => rank <= 5),
    mrr: perQuestion.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / perQuestion.length,
    perQuestion,
  };
}

export async function evaluate(filler = 1500) {
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(':memory:');
  const { keyById, idByKey } = seedHistory(store, { filler });
  const index = new SessionSearch(store.db);
  const manager = new SearchManager(index, store, null, new FormattingService(), new TimelineService());
  const keyword = QUESTIONS.map(q => index.searchObservations(q.question, { project: q.project, limit: 10, orderBy: 'relevance' }).map(row => row.id));

  const replacedKeys = new Set(STORY.flatMap(row => row.replaces ?? []));
  for (const row of STORY) if (row.replaces) applyCuration(store.db, { ids: [idByKey.get(row.replaces)!], action: 'replace', otherId: idByKey.get(row.key)! });
  const search = await Promise.all(QUESTIONS.map(async q =>
    ((await manager.search({ query: q.question, project: q.project, limit: 10, type: 'observations', format: 'json' })).observations as Array<{ id: number }>).map(row => row.id)));

  // Of the first story answer to each question about something that changed, is it the version that holds?
  const changed = QUESTIONS.map((question, at) => ({ question, at }))
    .filter(({ question }) => question.expected.some(key => replacedKeys.has(key)) || question.expected.some(key => STORY.find(row => row.key === key)?.replaces));
  const current = (ranked: number[][]) => changed.filter(({ question, at }) => {
    const first = ranked[at].map(id => keyById.get(id) ?? '').find(key => question.expected.includes(key));
    return first !== undefined && !replacedKeys.has(first);
  }).length;

  const mode = ModeManager.getInstance().getActiveMode();
  const config: ContextConfig = {
    totalObservationCount: 50, fullObservationCount: 0, sessionCount: 10, standingCount: 5, showReadTokens: false, showWorkTokens: false,
    observationTypes: new Set(mode.observation_types.map(type => type.id)), observationConcepts: new Set(mode.observation_concepts.map(concept => concept.id)),
    fullObservationField: 'narrative', showLastSummary: false, showLastMessage: false, mainAgentOnly: true,
  };
  const startup = ['ledger-api', 'ledger-web'].map(project => {
    const holding = STORY.filter(row => row.project === project && (row.type === 'decision' || row.concepts.includes('trade-off')) && !replacedKeys.has(row.key)).map(row => idByKey.get(row.key)!);
    const timeline = queryObservationsMulti(store, [project], config, undefined, hasCurationTables(store.db));
    const inTimeline = new Set(timeline.map(row => row.id));
    const withSection = new Set([...inTimeline, ...queryStanding(store.db, [project], config, timeline).map(item => item.memory.id)]);
    return { project, holding: holding.length, before: holding.filter(id => inTimeline.has(id)).length, after: holding.filter(id => withSection.has(id)).length };
  });
  store.close();
  return {
    recall: { keywordIndex: scoreRecall(keyword, keyById), search: scoreRecall(search, keyById) },
    currency: { questions: changed.length, keywordIndex: current(keyword), search: current(search) },
    startup,
  };
}

if (import.meta.main) {
  const result = await evaluate();
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    for (const [name, score] of Object.entries(result.recall)) {
      console.log(`${name.padEnd(13)} hit@1 ${(score.hitAt1 * 100).toFixed(0)}%  hit@5 ${(score.hitAt5 * 100).toFixed(0)}%  MRR ${score.mrr.toFixed(3)}`);
    }
    console.log(`first answer still holds: ${result.currency.keywordIndex} -> ${result.currency.search} of ${result.currency.questions}`);
    for (const row of result.startup) console.log(`startup ${row.project}: ${row.before} -> ${row.after} of ${row.holding} decisions that hold`);
    result.recall.search.perQuestion.forEach((row, at) => {
      const before = result.recall.keywordIndex.perQuestion[at].rank;
      if (row.rank !== 1 || before !== 1) console.log(`${String(before ?? '-').padStart(3)} -> ${String(row.rank ?? '-').padStart(2)}  ${row.kind.padEnd(10)} ${row.question}`);
    });
  }
}
