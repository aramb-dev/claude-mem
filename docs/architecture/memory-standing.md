# Whether a saved memory still holds

Memory recorded what was true on the day. Nothing recorded that a later session
undid it, so search, SessionStart and the viewer gave an old decision the same
voice as the one that replaced it. This adds that one fact and uses it
everywhere a memory is read.

## Contract

- A memory `holds`, is `replaced` by another memory, or is `retired`. The one
  definition is `src/ui/memory-standing.ts`; the one writer is `applyCuration`
  in `src/services/memory/standing/curation-store.ts`.
- Only a person changes a standing. Code may suggest a replacement, with the
  sentence that led to it. It never applies one, and agents have no tool for it.
- Nothing is rewritten. A correction is a new memory that replaces the old one
  in the same transaction. Marks can be taken back, and each is logged.
- A replaced memory stays findable. Its current version is listed before it.
- No model call. These reads and writes never create inference work, so they are
  outside the observer lifecycle and cannot cause spend.

## Decisions

**Beside the observations, not in them.** `memory_curation` and
`memory_curation_log` are created when a database opens, with no schema version
bump. An older build opens the same file and ignores them, so a downgrade works.
The cost: Cloud Sync, which copies observation rows, does not carry marks.

**Text rules for replacements, not a model.** A suggestion needs a shared file, a
sentence of change ("replaces", "moved from", "no longer") and the older title's
own subject in that sentence. That is cheap enough to ask on every open, gives
the reader the evidence, and fails by staying silent. It cannot see a replacement
that shares no file or never says so; a person links those by number.

**A small standing section at session start.** Newest-first context loses exactly
the decisions worth keeping. Pinned memories and a few older decisions are added
above the timeline, and are the last thing the context budget cuts.

**A page of corrections.** Recall draws a replaced claim struck through with the
current one written in under a proofreader's caret, so what holds is visible
before anything is read. The words say it too, for screen readers.

## Checking it

- `bun tests/evals/memory-recall/run.ts` scores recall, whether the first answer
  still holds, and what a session starts with, on an invented history.
- `bun scripts/bench-memory-recall.ts [rows]` times the reads.
- `bun scripts/seed-demo-memory.ts <empty directory>` builds a demo memory.
