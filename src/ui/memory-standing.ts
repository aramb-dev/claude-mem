// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a saved memory is still true: the one definition the store, the routes, SessionStart, the MCP answers and the
 * viewer import. It lives in src/ui, like app-places.ts, because the viewer's tsconfig cannot leave that folder.
 *
 *   holds ──replace──▶ replaced ──restore──▶ holds
 *     └────retire───▶ retired  ──restore──▶ holds
 *
 * Its one writer is applyCuration (src/services/memory/standing/curation-store.ts). A memory with no curation row holds.
 * Nothing is deleted by a move: a replaced or retired memory keeps its text and stays findable.
 */
export const MEMORY_STANDINGS = ['holds', 'replaced', 'retired'] as const;
export type MemoryStanding = (typeof MEMORY_STANDINGS)[number];

/** What a person can do to a memory's standing. `replace` and `not_replaced` name the other memory. */
export const CURATION_ACTIONS = ['pin', 'unpin', 'replace', 'not_replaced', 'retire', 'restore', 'correct'] as const;
export type CurationAction = (typeof CURATION_ACTIONS)[number];

/** The most pinned memories one project puts into SessionStart; more are kept and listed, and the newest pins win. */
export const MAX_PINNED_IN_CONTEXT = 10;

export function stillHolds(standing: MemoryStanding): boolean {
  return standing === 'holds';
}

/** The least a list needs to show a memory and link to it. */
export interface MemoryCard {
  id: number;
  project: string;
  type: string;
  title: string;
  created_at_epoch: number;
  standing: MemoryStanding;
  pinned: boolean;
  replaced_by: number | null;
}

/** A later memory whose own words say it took the place of an older one. Evidence for a person, never an automatic move. */
export interface SuccessorEvidence {
  memory: MemoryCard;
  /** The sentence that says so, from the later memory. */
  sentence: string;
  /** Words of the older memory's title found where the sentence names what was replaced. */
  terms: string[];
  sharedFiles: string[];
}

export interface FileNeighbour {
  memory: MemoryCard;
  sharedFiles: string[];
}

export interface CurationLogEntry {
  action: CurationAction;
  other: MemoryCard | null;
  at_epoch: number;
}

/** Everything known about one memory: GET /api/memory/:id/dossier. */
export interface MemoryDossier {
  memory: MemoryCard & {
    subtitle: string | null;
    narrative: string | null;
    facts: string[];
    concepts: string[];
    files_read: string[];
    files_modified: string[];
    occurrences: number;
  };
  origin: {
    platform: string;
    content_session_id: string | null;
    session_title: string | null;
    started_at_epoch: number | null;
    prompt: string | null;
    folder: string | null;
    model: string | null;
    /** Recorded tool calls this memory was written from. */
    tool_calls: number;
  };
  replacedBy: MemoryCard | null;
  replaces: MemoryCard[];
  possibleSuccessors: SuccessorEvidence[];
  earlier: FileNeighbour[];
  later: FileNeighbour[];
  history: CurationLogEntry[];
}

export interface BriefSession {
  platform: string;
  content_session_id: string;
  title: string;
  completed: string | null;
  next_steps: string | null;
  created_at_epoch: number;
}

/** What a person needs on coming back to a project: GET /api/memory/brief. */
export interface ProjectBrief {
  project: string;
  memories: number;
  firstAt: number | null;
  lastAt: number | null;
  lastSession: BriefSession | null;
  pinned: MemoryCard[];
  decisions: MemoryCard[];
  /** Decisions that hold in all, of which `decisions` is the first page. */
  decisionCount: number;
  gotchas: MemoryCard[];
  replaced: Array<{ old: MemoryCard; by: MemoryCard | null }>;
  /** Pairs a person has not judged yet. */
  toReview: Array<{ old: MemoryCard; evidence: SuccessorEvidence }>;
}

/** One answer of GET /api/memory/recall. */
export interface RecallRow extends MemoryCard {
  subtitle: string | null;
  excerpt: string | null;
  /** Set when this row was added or moved up because it replaced a match. */
  answersFor: number | null;
}

/** The most answers one recall question returns; the page says so when it is reached. */
export const RECALL_LIMIT = 40;
