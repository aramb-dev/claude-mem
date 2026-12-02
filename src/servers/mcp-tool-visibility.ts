import type { SelectedRuntime } from '../services/hooks/runtime-selector.js';
import { logger } from '../utils/logger.js';

export const SERVER_BETA_ONLY_TOOL_NAMES = [
  'observation_add',
  'observation_record_event',
  'observation_search',
  'observation_context',
  'observation_generation_status',
  'memory_add',
  'memory_search',
  'memory_context',
] as const;

const serverBetaOnlyToolNameSet = new Set<string>(SERVER_BETA_ONLY_TOOL_NAMES);

/**
 * Tools whose handlers require worker runtime (local search, note writes and raw tool I/O). Advertising them there only invites a call
 * that always fails with unsupported_runtime.
 */
export const WORKER_ONLY_TOOL_NAMES = ['dumb_search', 'save_memory', 'get_tool_uses', 'get_review_stack', 'import_review_cards'] as const;

const workerOnlyToolNameSet = new Set<string>(WORKER_ONLY_TOOL_NAMES);

export function getAdvertisedMcpToolsForRuntime<T extends { name: string }>(
  allTools: readonly T[],
  runtime: SelectedRuntime
): T[] {
  if (runtime === 'server') {
    return allTools.filter((tool) => !workerOnlyToolNameSet.has(tool.name));
  }
  logger.debug('SYSTEM', 'Filtering server-beta-only MCP tools from worker runtime advertisement', {
    runtime,
    hiddenToolCount: SERVER_BETA_ONLY_TOOL_NAMES.length,
  });
  return allTools.filter((tool) => !serverBetaOnlyToolNameSet.has(tool.name));
}

export const TEAMBRAIN_TOOL_NAMES = ['team_brief', 'team_search'] as const;

const teamBrainToolNameSet = new Set<string>(TEAMBRAIN_TOOL_NAMES);

/**
 * The team_* tools are advertised only once this install has joined a
 * TeamBrain team (CLAUDE_MEM_TEAMBRAIN_URL set): before that they could only
 * answer that TeamBrain is not set up.
 */
export function withoutUnjoinedTeamBrainTools<T extends { name: string }>(
  advertisedTools: readonly T[],
  teamBrainJoined: boolean
): T[] {
  if (teamBrainJoined) {
    return [...advertisedTools];
  }
  return advertisedTools.filter((tool) => !teamBrainToolNameSet.has(tool.name));
}
