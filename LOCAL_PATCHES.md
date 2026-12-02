# Local claude-mem workspace

This checkout tracks our changes on top of upstream claude-mem. `origin` is the
public aramb-dev fork and `upstream` is the original project. The current base
is upstream v17.2.0; our branch is `aramb/openrouter-batching`.
The first fork release is `17.2.1-aramb.1`. Increment the package version and
rebuild for every release: the plugin manager compares versions and can skip
new commits with an unchanged version.

The OpenRouter observer can combine consecutive, already-queued observations
with the same context. The batch defaults to 8 observations and 32,000 prompt
characters; image-bearing and oversized events remain separate. Configure
`CLAUDE_MEM_OPENROUTER_OBSERVATION_BATCH_SIZE` (1–32) and
`CLAUDE_MEM_OPENROUTER_OBSERVATION_BATCH_MAX_CHARS` in claude-mem settings.
Set the size to 1 to disable batching. This does not wait for a full batch.

To build after changing source, install the project's dependencies and run
`pnpm run build`. The executable worker bundle is
`plugin/scripts/worker-service.cjs`. Building does not install the bundle or
change either host's active plugin cache. Review and verify before installing.

To review upstream updates, run `git fetch upstream --tags`, inspect upstream
changes against this branch, then merge or rebase in a separate step. Rebuild
and verify before updating either host. Plugin updates may replace installed
local modifications; this repository preserves our source and build.

The root typecheck currently reports 86 errors in this dependency setup, with
the same errors on the unmodified v17.2.0 source. Track this separately from
changes made here.
