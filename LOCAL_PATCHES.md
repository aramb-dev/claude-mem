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

This fork removes the agent-facing work-state read and write tools, work-state
injection and guidance, and the auto-clear hook that asked agents to save
work state. Existing records and the internal storage used by My Work remain.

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

On this Mac, the `dev.aramb.claude-mem-fork-update` LaunchAgent runs
`scripts/aramb-fork-updater.py` hourly. It checks the fork marketplace and
updates both plugin installations when the observer is idle, then shares the
installed copy when the files match. The upstream claude-mem updater and
marketplace auto-update are disabled to prevent competing installations.
Failures are recorded in `~/.claude-mem/logs/aramb-fork-update.log`. The job
requires the worker on port 37701 and defers when it cannot confirm idleness.
After a new plugin version is installed, restart the host apps to load it.
Claude Code does not install the plugin's packages on an update, so the job does
that too. If a session still reports missing plugin dependencies, run the `node`
command in the message. Do not run `npx claude-mem install`: it installs the
upstream package and points the marketplace entry back at upstream.

## Built-in updater removed

The worker's own auto-updater is gone. Updates now run on one path only: the
`dev.aramb.claude-mem-fork-update` launchd job runs `scripts/aramb-fork-updater.py`
hourly, which refreshes the fork marketplace, updates the Claude Code plugin,
shares that install with Codex, and re-points the Antigravity hooks and MCP
config. It re-points Antigravity only while claude-mem's own hooks are still in
`~/.gemini/config/hooks.json`, so `claude-mem antigravity-cli uninstall` stays
in effect: the uninstall rewrites the cleaned file instead of deleting it.
`CLAUDE_MEM_AUTO_UPDATE` and `CLAUDE_MEM_AUTO_UPDATE_PROMOTED_RELEASE_URL`
are no longer read by the worker, `docs/public/auto-update.mdx` is gone, and
`npx claude-mem doctor` no longer prints an Auto-update row.
`scripts/aramb-fork-updater.py` refuses to run while Claude Code would also
update the same marketplace: it needs `autoUpdate` `false` on `thedotmack` in
Claude Code's `known_marketplaces.json`, and in its `extraKnownMarketplaces`
when that file names the marketplace. The guard reads Claude Code's files, not
claude-mem's settings, so it does not depend on the removed key. An old
`CLAUDE_MEM_AUTO_UPDATE` left in `~/.claude-mem/settings.json` is inert, and
the updater prints a note about it.
The auto-update state file and its reader are gone too: `src/services/auto-update/`
is empty, so the SessionStart launcher no longer warns about an interrupted
install and unreachable hooks no longer hold back for a planned restart.

## Recall and memory standing

Since `17.2.1-aramb.5` a saved memory can be pinned, corrected, or marked as
replaced or no longer true. The viewer's Recall page is where a person does it;
agents read the marks and cannot set them. `docs/architecture/memory-standing.md`
has the design. Upstream merges are likely to touch `SearchManager.ts`,
`ContextBuilder.ts` and `App.tsx`.

An observer on a local OpenAI-compatible endpoint no longer falls back to Claude
by default. Set `CLAUDE_MEM_LOCAL_ENDPOINT_CLAUDE_FALLBACK` to `true` for the
upstream behavior.
