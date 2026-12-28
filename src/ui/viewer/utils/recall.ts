import type { CurationAction, MemoryCard, MemoryDossier, MemoryStanding, ProjectBrief, RecallRow } from '../../memory-standing';
import { translateViewerError } from '../../i18n/errors';
import { KNOWN_OBSERVATION_TYPES, type Category } from './category';

type Translate = (english: string) => string;

/** A memory's standing in words, for its flag and for the Recall filter. */
export const STANDING_WORDS: Record<MemoryStanding, (t: Translate) => string> = {
  holds: t => t('Still holds'),
  replaced: t => t('Replaced'),
  retired: t => t('No longer true'),
};

/** What a line of a memory's history says happened; the other memory, when there is one, follows it. */
export const CURATION_WORDS: Record<CurationAction, (t: Translate) => string> = {
  pin: t => t('Pinned'),
  unpin: t => t('Unpinned'),
  replace: t => t('Marked as replaced by'),
  not_replaced: t => t('Kept beside'),
  retire: t => t('Marked as no longer true'),
  restore: t => t('Restored'),
  correct: t => t('Corrected by'),
};

/** A stored type as the viewer's kind; another mode's types read as Other, as on the timeline. */
export const kindOf = (type: string): Category => (KNOWN_OBSERVATION_TYPES.has(type) ? type as Category : 'other');

async function readJson<T>(response: Response): Promise<T> {
  if (response.ok) return await response.json() as T;
  // An older worker, or the server runtime, has none of these routes.
  const body = await response.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
  const said = [body?.error, body?.message].find((value): value is string => typeof value === 'string' && value !== '');
  if (response.status === 404 && !said?.startsWith('Memory #')) throw new Error('This memory worker does not have Recall. Update claude-mem, then restart its worker.');
  throw new Error(said ?? `The memory worker answered ${response.status}.`);
}

export interface RecallQuery { q: string; project: string; type: string; standing: MemoryStanding | '' }

export async function fetchRecall(query: RecallQuery, signal: AbortSignal): Promise<RecallRow[]> {
  const parameters = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== ''));
  return (await readJson<{ results: RecallRow[] }>(await fetch(`/api/memory/recall?${parameters}`, { signal }))).results;
}

export async function fetchBrief(project: string, decisions: number, signal: AbortSignal): Promise<ProjectBrief> {
  return readJson(await fetch(`/api/memory/brief?${new URLSearchParams({ project, decisions: String(decisions) })}`, { signal }));
}

export async function fetchDossier(id: number, signal: AbortSignal): Promise<MemoryDossier> {
  return readJson(await fetch(`/api/memory/${id}/dossier`, { signal }));
}

async function post<T>(address: string, body: unknown): Promise<T> {
  return readJson(await fetch(address, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
}

export async function curate(ids: number[], action: Exclude<CurationAction, 'correct'>, otherId?: number): Promise<void> {
  await post('/api/memory/curation', { ids, action, ...(otherId === undefined ? {} : { other_id: otherId }) });
}

export async function correctMemory(id: number, correction: { title: string; text: string; facts: string[] }): Promise<MemoryCard> {
  return (await post<{ memory: MemoryCard }>(`/api/memory/${id}/correct`, correction)).memory;
}

export function errorText(error: unknown, t: Translate): string {
  return translateViewerError(error instanceof Error ? error.message : String(error), t);
}

interface StoredMemory { id: number; type: string; project: string; title: string | null; subtitle: string | null; narrative: string | null; facts: string | null; files_modified: string | null; created_at_epoch: number }

/** The chosen memories as one Markdown note, to paste in a pull request, a design note or another tool. */
export async function memoriesAsMarkdown(ids: number[]): Promise<string> {
  const rows = await post<StoredMemory[]>('/api/observations/batch', { ids, limit: ids.length });
  const byId = new Map(rows.map(row => [row.id, row]));
  return ids.flatMap(id => byId.get(id) ?? []).map(markdown).join('\n\n');
}

function markdown(row: StoredMemory): string {
  const list = (json: string | null): string[] => {
    try { const value: unknown = JSON.parse(json || '[]'); return Array.isArray(value) ? value.map(String) : []; } catch { return []; }
  };
  const files = list(row.files_modified);
  return [
    `## ${row.title ?? `#${row.id}`}`,
    `_${row.type} · ${row.project} · ${new Date(row.created_at_epoch).toISOString().slice(0, 10)} · #${row.id}_`,
    row.narrative || row.subtitle,
    list(row.facts).map(fact => `- ${fact}`).join('\n'),
    files.length ? files.map(file => `\`${file}\``).join(', ') : null,
  ].filter(Boolean).join('\n\n');
}
