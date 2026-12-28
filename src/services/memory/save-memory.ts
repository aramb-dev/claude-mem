import type { DatabaseManager } from '../worker/DatabaseManager.js';
import type { SessionStore } from '../sqlite/SessionStore.js';
import { applyCuration, CurationError } from './standing/curation-store.js';
import { logger } from '../../utils/logger.js';
import { logChromaWriteFailure } from '../worker/search/errors.js';
import { notifyGrokBotIndex } from '../integrations/GrokBotIndexWriter.js';
import { notifyNotion } from '../integrations/NotionExporter.js';
import { DEFAULT_PLATFORM_SOURCE, normalizePlatformSource } from '../../shared/platform-source.js';
import { retainTextHeadTail } from '../../shared/text-truncation.js';
import { LOOKUP_ONLY_ALTERNATIVE_FINGERPRINT_KEY } from '../../shared/memory-save-replay.js';

export interface SaveMemoryInput {
  text: string;
  title?: string;
  project?: string;
  metadata?: Record<string, unknown>;
}

type StoredResult = ReturnType<SessionStore['storeObservation']>;
type ManualObservation = Parameters<SessionStore['storeObservation']>[2];

/** Everything outside SQLite that follows a memory a person wrote. Call it after the row is committed. */
function announceSavedMemory(
  dbManager: DatabaseManager, sessionId: string, project: string, observation: ManualObservation, result: StoredResult, platformSource?: string,
): void {
  dbManager.getCloudSync()?.notify();
  notifyGrokBotIndex();
  // A merged row keeps its original text and vector; never index the proposed
  // replacement content under the existing id.
  if (!result.mergedIntoExisting) dbManager.getChromaSync()?.syncObservation(result.id, sessionId, project, observation, 0, result.createdAtEpoch, platformSource).catch(error => {
      logChromaWriteFailure('CHROMA', 'Manual memory sync failed', { id: result.id }, error);
    });
  if (!result.mergedIntoExisting) notifyNotion({ observations: [observation], observationIds: [result.id], project, memorySessionId: sessionId, createdAtEpoch: result.createdAtEpoch });
}

/** Shared by explicit MCP notes and the opt-in file bridge; no LLM call. */
export function saveMemory(dbManager: DatabaseManager, defaultProject: string, input: SaveMemoryInput) {
  const persist = () => persistMemory(dbManager, defaultProject, input);
  // Take the write lock BEFORE the replay lookup, including across processes.
  return typeof input.metadata?.sourceFingerprint === 'string'
    ? dbManager.getConnection().transaction(persist).immediate()
    : persist();
}

function persistMemory(dbManager: DatabaseManager, defaultProject: string, input: SaveMemoryInput) {
  const text = input.text.trim();
  if (!text) throw new Error('Memory text must not be empty');
  const { title, metadata } = input;
  const metadataProject = typeof metadata?.project === 'string' && metadata.project.trim() ? metadata.project : '';
  const project = (input.project?.trim() ? input.project : '') || metadataProject || defaultProject;
  const platformSource = typeof metadata?.platformSource === 'string' ? metadata.platformSource : undefined;
  const sourceFingerprint = typeof metadata?.sourceFingerprint === 'string' ? metadata.sourceFingerprint : undefined;
  if (sourceFingerprint) {
    // Exact replay dedupe includes the project and source. It survives process crashes
    // between committing a note and saving the watcher's local checkpoint.
    const replayLookup = dbManager.getConnection().query(`SELECT o.id, o.title FROM observations o
      LEFT JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id
      WHERE o.project = ? AND COALESCE(NULLIF(s.platform_source, ''), '${DEFAULT_PLATFORM_SOURCE}') = ?
        AND CASE WHEN json_valid(o.metadata) THEN json_extract(o.metadata, '$.sourceFingerprint') END = ?
      ORDER BY o.id DESC LIMIT 1`);
    const platform = normalizePlatformSource(platformSource);
    // A client whose fingerprint for a source record changed between versions also names
    // the one an earlier version saved (src/shared/memory-save-replay.ts), so a record that
    // version saved is not saved again. Same query, so the same project and platform scoping.
    const alternativeValue = metadata?.[LOOKUP_ONLY_ALTERNATIVE_FINGERPRINT_KEY];
    const alternative = typeof alternativeValue === 'string' ? alternativeValue : undefined;
    const existing = (replayLookup.get(project, platform, sourceFingerprint)
      ?? (alternative ? replayLookup.get(project, platform, alternative) : null)) as { id: number; title: string } | null;
    if (existing) return { success: true, id: existing.id, title: existing.title, project, duplicate: true, message: `Memory already saved as observation #${existing.id}` };
  }
  // The alternative fingerprint is for the lookup above only; it is not saved with the note.
  const storedMetadata = metadata && Object.hasOwn(metadata, LOOKUP_ONLY_ALTERNATIVE_FINGERPRINT_KEY)
    ? Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== LOOKUP_ONLY_ALTERNATIVE_FINGERPRINT_KEY))
    : metadata;
  const store = dbManager.getSessionStore();
  const sessionId = store.getOrCreateManualSession(project, platformSource);
  const observation = {
    type: 'discovery', title: title?.trim() || retainTextHeadTail(text, 60, 0).head.trim() + (text.length > 60 ? '...' : ''),
    subtitle: 'Manual memory', facts: [] as string[], narrative: text, concepts: [] as string[],
    files_read: [] as string[], files_modified: [] as string[], metadata: storedMetadata ? JSON.stringify(storedMetadata) : null,
  };
  // A person can reuse a note title while changing its facts. Keep exact
  // content replay detection, but never discard an explicit save by title.
  const result = store.storeObservation(sessionId, project, observation, 0, 0, undefined, undefined, { skipTitleDedup: true });
  logger.info('HTTP', 'Manual observation saved', { id: result.id, project, title: observation.title });
  announceSavedMemory(dbManager, sessionId, project, observation, result, platformSource);
  return { success: true, id: result.id, title: observation.title, project,
    message: result.mergedIntoExisting ? `Memory matches existing observation #${result.id} (counted as a repeat)` : `Memory saved as observation #${result.id}` };
}

export interface CorrectionInput { title: string; text: string; facts: string[] }

/**
 * A correction is a new memory that replaces the old one, never an edit in place. The old text stays readable with its
 * session, and search, embeddings and Cloud Sync see an ordinary new row instead of one that changed under its id.
 */
export function correctMemory(dbManager: DatabaseManager, id: number, input: CorrectionInput) {
  const store = dbManager.getSessionStore();
  const original = store.db.query(`SELECT o.type, o.project, o.concepts, o.files_read, o.files_modified, s.platform_source
    FROM observations o LEFT JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id WHERE o.id = ?`).get(id) as {
      type: string; project: string; concepts: string | null; files_read: string | null; files_modified: string | null; platform_source: string | null;
    } | null;
  if (!original) throw new CurationError(404, `Memory #${id} not found`);
  const list = (json: string | null): string[] => {
    try {
      const value: unknown = JSON.parse(json || '[]');
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    } catch { return []; }
  };
  const platformSource = original.platform_source ?? undefined;
  const observation = {
    type: original.type, title: input.title.trim(), subtitle: `Corrects #${id}`, facts: input.facts, narrative: input.text.trim(),
    concepts: list(original.concepts), files_read: list(original.files_read), files_modified: list(original.files_modified),
    metadata: JSON.stringify({ corrects: id }),
  };
  const { sessionId, result } = store.db.transaction(() => {
    const session = store.getOrCreateManualSession(original.project, platformSource);
    const stored = store.storeObservation(session, original.project, observation, 0, 0, undefined, undefined, { skipTitleDedup: true });
    if (stored.id === id) throw new CurationError(400, 'The correction says the same as the memory');
    applyCuration(store.db, { ids: [id], action: 'correct', otherId: stored.id });
    return { sessionId: session, result: stored };
  }).immediate();
  announceSavedMemory(dbManager, sessionId, original.project, observation, result, platformSource);
  logger.info('HTTP', 'Memory corrected', { id, by: result.id });
  return { id: result.id, project: original.project };
}
