import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import * as fileSystem from 'fs';
import { tmpdir } from 'os';
import { join, win32 as windowsPath } from 'path';

import {
  autoUpdateCheck,
  bunRuntimeCheck,
  databaseFileCheck,
  DATABASE_WAL_STEADY_STATE_BYTES,
  hookLauncherCheck,
  legacyAliasCheck,
  observerProviderCheck,
  probeChromaDiagnostics,
  probeWorkerDependencies,
  treeSitterCliCheck,
  workerDependencyChecks,
  workerDoctorHealthChecks,
} from '../../src/npx-cli/commands/doctor.js';
import * as launcher from '../../src/launcher/install-launcher.js';
import { LAUNCHER_PROTOCOL } from '../../src/launcher/launcher-protocol.js';
import { DEPENDENCY_STATUS_LABELS } from '../../src/shared/dependency-health.js';
import * as workerUtils from '../../src/shared/worker-utils.js';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';
import * as hostDiagnosis from '../../src/shared/openai-compat-host-diagnosis.js';
import {
  HOST_MODEL_STATUS_WORDS,
  type HostModelDiagnostic,
  type HostModelStatus,
} from '../../src/shared/openai-compat-host-diagnosis.js';

// `npx claude-mem doctor` reads the worker's /api/admin/doctor `health.chroma`
// block (#3362). These rows are optional: a missing, malformed or unreachable
// payload must never produce a row or change the worker's own status.

const WORKER_URL = 'http://127.0.0.1:37777';
const OVERRIDES = ['onnxruntime>=1.20', 'protobuf<7', 'chromadb==1.5.9'];

let fetchSpy: ReturnType<typeof spyOn> | null = null;
let requestedUrls: string[] = [];

function workerReportingChroma(chroma: unknown, status = 200): void {
  fetchSpy?.mockImplementation(async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify({ health: { chroma } }), { status });
  });
}

function workerReportingDependencies(dependencies: unknown, status = 200): void {
  fetchSpy?.mockImplementation(async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify({ health: { dependencies } }), { status });
  });
}

function chromaState(overrides: Record<string, unknown> = {}) {
  return {
    count: 1,
    lastExit: { timestamp: '2026-07-23T12:00:00.000Z', code: null, signal: 'SIGSEGV' },
    chromaMcpVersion: '0.2.6',
    dependencyOverrides: OVERRIDES,
    prewarm: { consecutiveFailures: 0, state: 'ok' },
    ...overrides,
  };
}

describe('npx doctor Chroma diagnostics', () => {
  beforeEach(() => {
    requestedUrls = [];
    fetchSpy = spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = null;
  });

  it('reports the last exit by signal with versions and overrides', async () => {
    workerReportingChroma(chromaState());

    const [row, ...rest] = await probeChromaDiagnostics(WORKER_URL);

    expect(requestedUrls).toEqual([`${WORKER_URL}/api/admin/doctor`]);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ name: 'Chroma child exits', status: 'warn', required: false });
    expect(row.detail).toContain('1 unexpected exit(s) since the worker started, last by signal SIGSEGV');
    expect(row.detail).toContain('2026-07-23T12:00:00.000Z');
    expect(row.detail).toContain('chroma-mcp 0.2.6');
    expect(row.detail).toContain('onnxruntime>=1.20, protobuf<7, chromadb==1.5.9');
  });

  it('reports a crash inside chroma-mcp as uvx\'s exit code', async () => {
    // uvx is the direct child: a SIGSEGV in the Python engine arrives as uvx's
    // exit code, with no signal on uvx itself.
    workerReportingChroma(chromaState({
      count: 3,
      lastExit: { timestamp: '2026-07-23T12:00:00.000Z', code: 139, signal: null },
    }));

    const [row] = await probeChromaDiagnostics(WORKER_URL);

    expect(row.detail).toContain('3 unexpected exit(s) since the worker started, last by exit code 139');
  });

  it('warns when the prewarm breaker has paused or stopped spawning uvx', async () => {
    workerReportingChroma(chromaState({ count: 0, lastExit: null, prewarm: { consecutiveFailures: 20, state: 'stopped' } }));
    const stopped = await probeChromaDiagnostics(WORKER_URL);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ name: 'Chroma prewarm', status: 'warn', required: false });
    expect(stopped[0].detail).toContain('stopped after 20 consecutive uvx failures');

    workerReportingChroma(chromaState({ count: 0, lastExit: null, prewarm: { consecutiveFailures: 6, state: 'paused' } }));
    const paused = await probeChromaDiagnostics(WORKER_URL);
    expect(paused[0].detail).toContain('paused after 6 consecutive uvx failures');
  });

  it('warns when a corrupt collection was dropped and is being rebuilt (#3202)', async () => {
    workerReportingChroma(chromaState({
      count: 0,
      lastExit: null,
      collectionDrop: {
        collection: 'cm__claude-mem',
        droppedAt: '2026-09-30T10:00:00.000Z',
        documentCount: 48213,
        error: 'Failed to apply logs to the hnsw segment writer',
      },
    }));

    const rows = await probeChromaDiagnostics(WORKER_URL);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Chroma collection', status: 'warn', required: false });
    expect(rows[0].detail).toContain('cm__claude-mem had a corrupt HNSW segment and was dropped at 2026-09-30T10:00:00.000Z (48213 documents)');
    expect(rows[0].detail).toContain('rebuilt from SQLite');
  });

  it('shows no rows for a healthy child, including from an older worker without prewarm state', async () => {
    workerReportingChroma({ ...chromaState({ count: 0, lastExit: null }), prewarm: undefined });

    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);
  });

  it('shows no rows when the worker is unreachable or the endpoint fails', async () => {
    fetchSpy?.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);

    workerReportingChroma(chromaState(), 500);
    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);
  });

  it('ignores a missing or malformed admin Chroma payload', async () => {
    workerReportingChroma({ count: 'not-a-number' });
    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);

    workerReportingChroma(chromaState({ prewarm: { consecutiveFailures: 3, state: 'exploded' } }));
    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);

    workerReportingChroma(undefined);
    expect(await probeChromaDiagnostics(WORKER_URL)).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('npx doctor tree-sitter CLI row', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'doctor-tree-sitter-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('checks the executable at the plugin root the worker runs from', async () => {
    const cliDir = join(root, 'node_modules', 'tree-sitter-cli');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, 'tree-sitter'), "#!/usr/bin/env node\nprocess.stdout.write('tree-sitter 0.26.8\\n');\n");
    chmodSync(join(cliDir, 'tree-sitter'), 0o755);

    expect(await treeSitterCliCheck(root)).toMatchObject({ name: 'tree-sitter CLI', status: 'ok', required: false });
  });

  function writeCli(dir: string, script: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tree-sitter'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'tree-sitter'), 0o755);
  }

  it('warns with the repair hint when the executable is missing', async () => {
    const row = await treeSitterCliCheck(root, join(root, 'empty-path'));
    expect(row).toMatchObject({ status: 'warn', required: false });
    expect(row.detail).toContain('missing at');
    expect(row.detail).toContain('npx claude-mem repair');
    expect(row.detail).toContain('on PATH');
  });

  // #4858: musl has no tree-sitter release build, so the package-local one is
  // missing, but the parser falls back to a working tree-sitter on PATH.
  it('is ok when the package-local executable is missing but a working one is on PATH', async () => {
    const pathDir = join(root, 'path-bin');
    writeCli(pathDir, 'echo "tree-sitter 0.26.9"');

    const row = await treeSitterCliCheck(root, pathDir);
    expect(row).toMatchObject({ status: 'ok', detail: 'tree-sitter on PATH' });
  });

  it('is ok when the package-local executable cannot run but a working one is on PATH', async () => {
    writeCli(join(root, 'node_modules', 'tree-sitter-cli'), "echo 'Error loading shared library' >&2\nexit 127");
    const pathDir = join(root, 'path-bin');
    writeCli(pathDir, 'echo "tree-sitter 0.26.9"');

    const row = await treeSitterCliCheck(root, pathDir);
    expect(row).toMatchObject({ status: 'ok', detail: join(pathDir, 'tree-sitter') });
  });

  it('reports why the package-local executable cannot run when nothing on PATH works', async () => {
    writeCli(join(root, 'node_modules', 'tree-sitter-cli'), "echo 'Error loading shared library' >&2\nexit 127");

    const row = await treeSitterCliCheck(root, join(root, 'empty-path'));
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('Error loading shared library');
  });
});

describe('npx doctor Bun runtime', () => {
  it('warns about rebuilding with an older Bun on macOS', () => {
    const result = bunRuntimeCheck('1.4.0', 'darwin');
    expect(result).toMatchObject({ status: 'warn', required: true });
    expect(result.detail).toContain('1.4.1');
    expect(result.detail).toContain('bun upgrade');
  });

  it('accepts a supported Bun on macOS and leaves the Linux minimum alone', () => {
    expect(bunRuntimeCheck('v1.4.1', 'darwin')).toMatchObject({ status: 'ok', detail: 'v1.4.1' });
    expect(bunRuntimeCheck('1.4.0', 'linux').status).toBe('ok');
    expect(bunRuntimeCheck(null, 'darwin').status).toBe('fail');
  });
});

describe('npx doctor legacy shell alias', () => {
  it('is ok when no shell rc carries the alias', () => {
    expect(legacyAliasCheck([])).toMatchObject({ name: 'Legacy shell alias', status: 'ok', required: false });
  });

  it('warns, names the files, and points at the command that strips the alias', () => {
    const result = legacyAliasCheck([
      { filePath: '/home/u/.bashrc', spansMultipleLines: false },
      { filePath: '/home/u/.zshrc', spansMultipleLines: false },
    ]);
    expect(result.status).toBe('warn');
    expect(result.required).toBe(false);
    expect(result.detail).toContain('/home/u/.bashrc');
    expect(result.detail).toContain('/home/u/.zshrc');
    expect(result.detail).toContain('npx claude-mem install');
  });

  // install leaves a multiline definition alone (deleting its first line would
  // break the shell rc), so pointing at install would never fix it.
  it('tells the user to remove a multiline alias by hand, not to run install', () => {
    const result = legacyAliasCheck([{ filePath: '/home/u/.bashrc', spansMultipleLines: true }]);
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('/home/u/.bashrc');
    expect(result.detail).toContain('by hand');
    expect(result.detail).not.toContain('npx claude-mem install');
  });

  it('gives each file its own fix when only one alias spans multiple lines', () => {
    const result = legacyAliasCheck([
      { filePath: '/home/u/.bashrc', spansMultipleLines: true },
      { filePath: '/home/u/.zshrc', spansMultipleLines: false },
    ]);
    expect(result.detail).toContain('run `npx claude-mem install` to remove it from /home/u/.zshrc');
    expect(result.detail).toContain('remove it by hand from /home/u/.bashrc');
  });
});

// `npx claude-mem doctor` runs with npx's own `node_modules/.bin` first on PATH, so the first `claude-mem` there is
// this CLI, not the hook launcher. Hooks run outside npx and find the launcher, so doctor must look past itself.
describe.skipIf(process.platform === 'win32')('npx doctor hook launcher', () => {
  let root: string;
  let npxBin: string;
  let runningCli: string;
  let launcherDir: string;

  function executable(path: string, output: string): void {
    writeFileSync(path, `#!/bin/sh\necho ${output}\n`);
    chmodSync(path, 0o755);
  }

  function host(pathValue: string, platform: NodeJS.Platform = 'linux') {
    return { homeDirectory: root, platform, environmentVariables: { PATH: pathValue } };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'doctor-launcher-'));
    // npx runs packages from npm's cache, `<cache>/_npx/<hash>/node_modules`.
    const cliDir = join(root, '_npx', 'abc123', 'node_modules', 'claude-mem', 'dist', 'npx-cli');
    npxBin = join(root, '_npx', 'abc123', 'node_modules', '.bin');
    launcherDir = join(root, 'local-bin');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(npxBin, { recursive: true });
    mkdirSync(launcherDir, { recursive: true });
    runningCli = join(cliDir, 'index.js');
    executable(runningCli, '13.41.0');
    symlinkSync('../claude-mem/dist/npx-cli/index.js', join(npxBin, 'claude-mem'));
    executable(join(launcherDir, 'claude-mem'), String(LAUNCHER_PROTOCOL));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('checks the launcher behind its own npx bin, not itself', () => {
    const result = hookLauncherCheck(host(`${npxBin}:${launcherDir}:/usr/bin:/bin`), runningCli);
    expect(result.status).toBe('ok');
    expect(result.detail).toContain(join(launcherDir, 'claude-mem'));
  });

  // A launcher that answers runs on this macOS; only macOS 27 kills it, so doctor warns instead of failing (#5247).
  it('warns on macOS when a launcher answers --version but fails signature verification', () => {
    const launcher = join(launcherDir, 'claude-mem');
    const verify = (binaryPath: string) => {
      expect(binaryPath).toBe(launcher);
      return { status: 1, stderr: 'invalid signature\n' };
    };

    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, verify, '1.4.1');

    expect(result).toMatchObject({ status: 'warn', required: true });
    expect(result.detail).toContain('codesign --verify --strict');
    expect(result.detail).toContain('invalid signature');
    expect(result.detail).toContain('macOS 27 will kill it');
    // The installer keeps a launcher that answers the current protocol, so it has to be moved first.
    expect(result.detail).toContain('move it aside, then run `npx claude-mem install`');
    expect(result.detail).not.toContain('bun upgrade');
  });

  // Bun below 1.4.1 builds the same rejected signature, so moving the launcher aside first would only rebuild it broken.
  it('names bun upgrade before the rebuild when an old Bun built a launcher that fails verification', () => {
    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, () => ({ status: 1, stderr: 'invalid signature' }), 'v1.4.0');

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('run `bun upgrade` first (Bun 1.4.0 builds a launcher macOS 27 rejects; 1.4.1 or newer does not), then move it aside');
  });

  it('rebuilds an older-protocol launcher that fails verification without moving it aside', () => {
    executable(join(launcherDir, 'claude-mem'), String(LAUNCHER_PROTOCOL - 1));
    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, () => ({ status: 1, stderr: 'invalid signature' }), '1.4.1');

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('run `npx claude-mem install`');
    expect(result.detail).not.toContain('move it aside');
  });

  // `npx claude-mem install` rebuilds a killed launcher in place (#5253), so the hint never asks to move it.
  it('fails a macOS launcher killed before --version can answer and says the install rebuilds it', () => {
    const launcher = join(launcherDir, 'claude-mem');
    writeFileSync(launcher, '#!/bin/sh\nkill -KILL $$\n# usage: claude-mem hook <platform> <event>\n# continuing without memory\n');
    const verify = () => ({ status: 1, stderr: 'code object is not signed at all' });

    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, verify, '1.4.1');
    expect(result).toMatchObject({ status: 'fail', required: true });
    expect(result.detail).toContain('killed by SIGKILL');
    expect(result.detail).toContain('code object is not signed at all');
    expect(result.detail).toContain('run `npx claude-mem install`, which rebuilds it');
    expect(result.detail).not.toContain('move it aside');
    expect(result.detail).not.toContain('bun upgrade');

    const withOldBun = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, verify, '1.3.12');
    expect(withOldBun.status).toBe('fail');
    expect(withOldBun.detail).toContain('run `bun upgrade` first (Bun 1.3.12');
    expect(withOldBun.detail).toContain('then run `npx claude-mem install`, which rebuilds it');
  });

  // codesign missing or timed out proves nothing about the launcher, so it cannot fail a required check.
  it('warns, not fails, when codesign could not run on a working launcher', () => {
    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, () => ({ status: null, stderr: 'spawnSync codesign ENOENT' }), '1.4.1');

    expect(result).toMatchObject({ status: 'warn', required: true });
    expect(result.detail).toContain(`protocol ${LAUNCHER_PROTOCOL}`);
    expect(result.detail).toContain('could not check its code signature (spawnSync codesign ENOENT)');
  });

  it('keeps the protocol result for a signed launcher', () => {
    const result = hookLauncherCheck(host(launcherDir, 'darwin'), runningCli, () => ({
      status: 0,
      stderr: '',
    }));

    expect(result.status).toBe('ok');
    expect(result.detail).toContain(`protocol ${LAUNCHER_PROTOCOL}`);
  });

  it('still fails when another claude-mem that is not the launcher comes first', () => {
    const otherDir = join(root, 'other');
    mkdirSync(otherDir);
    executable(join(otherDir, 'claude-mem'), '13.15.0');
    const result = hookLauncherCheck(host(`${otherDir}:${launcherDir}:/usr/bin:/bin`), runningCli);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain(join(otherDir, 'claude-mem'));
  });

  it('still fails when a persistent install of this CLI comes before the launcher', () => {
    // A global `npm i -g claude-mem` is the CLI, not the launcher, and hooks reach it first. Only npx's copy is skipped.
    const globalRoot = join(root, 'npm-global');
    const globalCli = join(globalRoot, 'lib', 'node_modules', 'claude-mem', 'dist', 'npx-cli', 'index.js');
    const globalBin = join(globalRoot, 'bin');
    mkdirSync(join(globalCli, '..'), { recursive: true });
    mkdirSync(globalBin, { recursive: true });
    executable(globalCli, '13.41.0');
    symlinkSync(globalCli, join(globalBin, 'claude-mem'));
    const result = hookLauncherCheck(host(`${globalBin}:${launcherDir}:/usr/bin:/bin`), globalCli);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain(join(globalBin, 'claude-mem'));
  });

    it('reports a missing launcher when the only claude-mem on PATH is itself', () => {
    const result = hookLauncherCheck(host(`${npxBin}:/usr/bin:/bin`), runningCli);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('not on PATH');
  });
});

describe('npx doctor Windows hook launcher', () => {
  const homeDirectory = String.raw`C:\Users\Fixture User`;
  const npmModules = windowsPath.join(homeDirectory, '.npm', '_npx', 'abc123', 'node_modules');
  const npxBin = windowsPath.join(npmModules, '.bin');
  const npxShim = windowsPath.join(npxBin, 'claude-mem.cmd');
  const runningCli = windowsPath.join(npmModules, 'claude-mem', 'dist', 'npx-cli', 'index.js');
  const launcherDir = windowsPath.join(homeDirectory, '.local', 'bin');
  const launcherPath = windowsPath.join(launcherDir, 'claude-mem.exe');

  afterEach(() => mock.restore());

  it.each([npxBin, `"${npxBin}"`])('finds the installed launcher after the npx entry %s', (pathEntry) => {
    spyOn(fileSystem, 'realpathSync').mockImplementation((path) => {
      if (path === runningCli) return runningCli;
      throw new Error('fixture file not found');
    });
    spyOn(fileSystem, 'readFileSync').mockImplementation((path) => {
      if (path === npxShim) return String.raw`"%_prog%" "%dp0%\..\claude-mem\dist\npx-cli\index.js" %*`;
      throw new Error('fixture file not found');
    });
    spyOn(fileSystem, 'existsSync').mockImplementation((path) => path === npxShim || path === launcherPath);
    const probe = spyOn(launcher, 'probeLauncherVersion').mockImplementation((path) => ({
      protocol: path === launcherPath ? LAUNCHER_PROTOCOL : null,
      failure: path === launcherPath ? null : 'not a hook launcher',
      failedToStart: false,
      signal: null,
    }));

    const result = hookLauncherCheck({
      homeDirectory,
      platform: 'win32',
      environmentVariables: { PATH: `${pathEntry};${launcherDir}` },
    }, runningCli);

    expect(result.status).toBe('ok');
    expect(result.detail).toContain(launcherPath);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(launcherPath);
  });
});

// The Auto-update row, from fixtures: the state file as the worker and the
// supervisor write it, the install's shape as the notice's checks read it, and
// scripted readers, so the off reasons are the worker's. Nothing here reads
// the real ~/.claude or ~/.claude-mem.
describe('npx doctor observerProviderCheck (#5359)', () => {
  type Input = Parameters<typeof observerProviderCheck>[0];
  const cases: Array<{
    name: string; input: Partial<Input> & Pick<Input, 'provider'>; status: 'ok' | 'warn';
    fragments?: string[]; detail?: string;
  }> = [
    {
      name: 'passes when configured for claude and Claude CLI is detected',
      input: { provider: 'claude', claudeDetected: true, detectedClaudeVersion: '2.1.316' }, status: 'ok',
      fragments: ['claude (Claude Code v2.1.316)'],
    },
    {
      name: 'warns when configured for claude and Claude CLI is missing but Codex CLI is detected on PATH',
      input: { provider: 'claude', codexDetected: true, codexOnPath: true }, status: 'warn',
      fragments: ['Claude CLI not found on PATH or at CLAUDE_CODE_PATH',
        'Codex CLI is available — set CLAUDE_MEM_PROVIDER to codex in ~/.claude-mem/settings.json'],
    },
    {
      name: 'warns with CLAUDE_MEM_CODEX_PATH when Codex is detected at an off-PATH bundle location',
      input: { provider: 'claude', codexDetected: true, codexOnPath: false, codexPath: '/Applications/Codex.app/Contents/Resources/codex' }, status: 'warn',
      fragments: ['set CLAUDE_MEM_PROVIDER to codex and CLAUDE_MEM_CODEX_PATH to "/Applications/Codex.app/Contents/Resources/codex"'],
    },
    {
      name: 'warns when configured for claude and neither Claude nor Codex is detected',
      input: { provider: 'claude' }, status: 'warn',
      fragments: ['Claude CLI not found on PATH or at CLAUDE_CODE_PATH'],
    },
    {
      name: 'passes when configured for codex and Codex CLI is on PATH',
      input: { provider: 'codex', codexDetected: true, codexOnPath: true }, status: 'ok',
      fragments: ['codex (Codex CLI available)'],
    },
    {
      name: 'warns when configured for codex without path override and codex is only in app bundle',
      input: { provider: 'codex', codexDetected: true, codexOnPath: false, codexPath: '/Applications/Codex.app/Contents/Resources/codex' }, status: 'warn',
      fragments: ['codex is not on PATH. Found at /Applications/Codex.app/Contents/Resources/codex',
        'set CLAUDE_MEM_CODEX_PATH to "/Applications/Codex.app/Contents/Resources/codex"'],
    },
    {
      name: 'handles explicit CLAUDE_MEM_CODEX_PATH configured: ok',
      input: { provider: 'codex', codexDetected: true, codexPath: '/opt/custom/codex', configuredCodexPath: '/opt/custom/codex' }, status: 'ok',
      detail: 'codex (/opt/custom/codex)',
    },
    {
      name: 'handles explicit CLAUDE_MEM_CODEX_PATH configured: missing',
      input: { provider: 'codex', configuredCodexPath: '/nonexistent/codex' }, status: 'warn',
      fragments: ['CLAUDE_MEM_CODEX_PATH "/nonexistent/codex" is missing or not executable'],
    },
    {
      name: 'handles explicit CLAUDE_MEM_CODEX_PATH configured: tilde',
      input: { provider: 'codex', configuredCodexPath: '~/bin/codex' }, status: 'warn',
      fragments: ['starts with ~, which the worker does not expand'],
    },
    {
      name: 'warns when configured for codex and Codex CLI is missing completely',
      input: { provider: 'codex' }, status: 'warn',
      fragments: ['codex configured, but Codex CLI not found on PATH or at CLAUDE_MEM_CODEX_PATH'],
    },
    {
      name: 'validates openrouter provider with and without API key: withKey',
      input: { provider: 'openrouter', hasOpenRouterKey: true }, status: 'ok',
      fragments: ['API key configured'],
    },
    {
      name: 'validates openrouter provider with and without API key: withoutKey',
      input: { provider: 'openrouter', hasOpenRouterKey: false }, status: 'warn',
      fragments: ['no API key configured'],
    },
    {
      name: 'validates gemini provider with and without API key: withKey',
      input: { provider: 'gemini', hasGeminiKey: true }, status: 'ok',
      fragments: ['API key configured'],
    },
    {
      name: 'validates gemini provider with and without API key: withoutKey',
      input: { provider: 'gemini', hasGeminiKey: false }, status: 'warn',
      fragments: ['no API key configured'],
    },
    {
      name: 'validates openai-compatible provider configurations (#5359): noEndpoint',
      input: { provider: 'openai-compatible', openaiCompat: { hasEndpoint: false, hasModel: false, hasKey: false, requiresKey: false } }, status: 'warn',
      fragments: ['no endpoint URL or preset is set'],
    },
    {
      name: 'validates openai-compatible provider configurations (#5359): noModel',
      input: { provider: 'openai-compatible',
        openaiCompat: { hasEndpoint: true, hasModel: false, hasKey: false, requiresKey: false, endpointUrl: 'https://integrate.api.nvidia.com/v1' } }, status: 'warn',
      fragments: ['no model is configured'],
    },
    {
      name: 'validates openai-compatible provider configurations: a disabled default stays selected',
      input: { provider: 'openai-compatible',
        openaiCompat: { hasEndpoint: true, hasModel: false, hasKey: true, requiresKey: true, defaultDisabled: true, endpointUrl: 'https://custom.example.com/v1' } }, status: 'warn',
      fragments: ['CLAUDE_MEM_OPENAI_COMPAT_DEFAULT_MODEL=none', 'provider stays selected'],
    },
    {
      name: 'none-with-usable-host-model-reports-the-served-id',
      input: { provider: 'openai-compatible',
        openaiCompat: { hasEndpoint: true, hasModel: false, hasKey: true, requiresKey: true, defaultDisabled: true, hostServedModel: 'endpoint-main', endpointUrl: 'https://custom.example.com/v1' } }, status: 'ok',
      fragments: ['endpoint-main', 'host model'],
    },
    {
      name: 'none-with-missing-key-names-the-key-remedy',
      input: { provider: 'openai-compatible',
        openaiCompat: { hasEndpoint: true, hasModel: false, hasKey: false, requiresKey: true, defaultDisabled: true, hostServedModel: 'endpoint-main', endpointUrl: 'https://custom.example.com/v1' } }, status: 'warn',
      fragments: ['CLAUDE_MEM_OPENAI_COMPAT_API_KEY', 'OPENAI_COMPAT_API_KEY'],
    },
    {
      name: 'validates openai-compatible provider configurations (#5359): missingKey',
      input: { provider: 'openai-compatible',
        openaiCompat:
         { hasEndpoint: true,
           hasModel: true,
           hasKey: false,
           requiresKey: true,
           endpointUrl: 'https://integrate.api.nvidia.com/v1',
           model: 'nvidia/nemotron-3.5' } }, status: 'warn',
      fragments: ['required API key is missing'],
    },
    {
      name: 'validates openai-compatible provider configurations (#5359): validRemote',
      input: { provider: 'openai-compatible',
        openaiCompat:
         { hasEndpoint: true,
           hasModel: true,
           hasKey: true,
           requiresKey: true,
           endpointUrl: 'https://integrate.api.nvidia.com/v1',
           model: 'nvidia/nemotron-3.5' } }, status: 'ok',
      detail: 'openai-compatible (nvidia/nemotron-3.5 via https://integrate.api.nvidia.com/v1)',
    },
    {
      name: 'validates openai-compatible provider configurations (#5359): validLocalNoKey',
      input: { provider: 'openai-compatible',
        openaiCompat: { hasEndpoint: true, hasModel: true, hasKey: false, requiresKey: false, endpointUrl: 'http://localhost:11434/v1', model: 'llama3' } }, status: 'ok',
      detail: 'openai-compatible (llama3 via http://localhost:11434/v1)',
    },
    {
      name: 'warns when provider value is unrecognized: unknown',
      input: { provider: 'unsupported-llm' }, status: 'warn',
      fragments: ['Unknown provider "unsupported-llm"'],
    },
  ];

  it.each(cases)('$name', ({ input, status, fragments, detail }) => {
    const result = observerProviderCheck({ claudeDetected: false, codexDetected: false, ...input });
    expect(result).toMatchObject({ name: 'Observer provider', status, required: false });
    if (detail !== undefined) expect(result.detail).toBe(detail);
    for (const fragment of fragments ?? []) expect(result.detail).toContain(fragment);
  });

  it('reports a disabled implicit default without duplicating the resolver', () => {
    const source = readFileSync('src/npx-cli/commands/doctor.ts', 'utf-8');
    expect(source).toContain('resolvePresetDefaultModel(');
    expect(source).toContain('CLAUDE_MEM_OPENAI_COMPAT_DEFAULT_MODEL');
    expect(source).not.toContain('compatConfiguredModel || compatPreset.defaultModel');
    expect(source).toContain('fallbackModel: compatModel');
    expect(source).not.toContain('fallbackModel: compatPreset.defaultModel');
    expect(source.indexOf('const compatModel =')).toBeLessThan(source.indexOf('diagnoseHostModel('));
    // The disabled-default wording is derived from the shared resolver, not a
    // second copy of the `none` rule, and reaches the provider row.
    expect(source).toMatch(/defaultDisabled[,:]/);
    expect(source.indexOf('const defaultDisabled =')).toBeLessThan(source.lastIndexOf('observerProviderCheck('));
  });
});

describe('npx doctor probeWorkerDependencies (#5359)', () => {
  beforeEach(() => {
    requestedUrls = [];
    fetchSpy = spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = null;
  });

  it('surfaces worker claude_cli setup_required with Codex alternative when codex is installed on PATH', async () => {
    workerReportingDependencies({
      degraded: true,
      statuses: [
        {
          dependency: 'claude_cli',
          kind: 'setup_required',
          message: 'Claude executable not found',
          remediation: 'Install Claude Code CLI',
        },
      ],
    });

    const rows = await probeWorkerDependencies(WORKER_URL, true, true);

    expect(requestedUrls).toEqual([`${WORKER_URL}/api/admin/doctor`]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Claude CLI setup',
      status: 'warn',
      required: false,
    });
    expect(rows[0].detail).toContain('Claude executable not found');
    expect(rows[0].detail).toContain('Codex CLI is installed; you can switch by setting CLAUDE_MEM_PROVIDER to codex');
    expect(rows[0].detail).toContain('Install Claude Code CLI');
  });

  it('surfaces worker claude_cli setup_required with explicit CLAUDE_MEM_CODEX_PATH when codex is off PATH', async () => {
    workerReportingDependencies({
      degraded: true,
      statuses: [
        {
          dependency: 'claude_cli',
          kind: 'setup_required',
          message: 'Claude executable not found',
          remediation: 'Install Claude Code CLI',
        },
      ],
    });

    const rows = await probeWorkerDependencies(WORKER_URL, true, false, '/Applications/Codex.app/Contents/Resources/codex');
    expect(rows[0].detail).toContain('Codex CLI is installed at /Applications/Codex.app/Contents/Resources/codex');
    expect(rows[0].detail).toContain('CLAUDE_MEM_CODEX_PATH to "/Applications/Codex.app/Contents/Resources/codex"');
  });

  it('surfaces worker claude_cli setup_required without Codex alternative when codex is not installed', async () => {
    workerReportingDependencies({
      degraded: true,
      statuses: [
        {
          dependency: 'claude_cli',
          kind: 'setup_required',
          message: 'Claude executable not found',
          remediation: 'Install Claude Code CLI',
        },
      ],
    });

    const rows = await probeWorkerDependencies(WORKER_URL, false);
    expect(rows[0].detail).toContain('Claude executable not found');
    expect(rows[0].detail).not.toContain('Codex CLI is installed');
  });

  it('surfaces codex_cli, uvx, and chroma degraded statuses', () => {
    const statuses = [
      { dependency: 'codex_cli', kind: 'setup_required', message: 'Codex CLI missing', remediation: 'codex login' },
      { dependency: 'uvx', kind: 'vector_search_unavailable', message: 'uvx not on PATH', remediation: 'brew install uv' },
      { dependency: 'chroma', kind: 'vector_search_unavailable', message: 'port in use', remediation: 'stop worker' },
      { dependency: 'observer_dir', kind: 'setup_required', message: 'directory not writable', remediation: 'chmod' },
    ];

    const rows = workerDependencyChecks(statuses);
    expect(rows).toHaveLength(4);
    expect(rows.map(r => r.name)).toEqual([
      'Codex CLI setup',
      'uvx (vector search)',
      'Chroma vector search',
      'Observer data directory',
    ]);
    expect(rows.every(r => r.status === 'warn' && !r.required)).toBe(true);
  });

  it('names every dependency the worker can report from the shared label table', () => {
    for (const [dependency, labels] of Object.entries(DEPENDENCY_STATUS_LABELS)) {
      const rows = workerDependencyChecks([{ dependency, kind: labels.kind, message: 'broken', remediation: 'fix it' }]);

      expect(rows).toEqual([{ name: labels.doctorCheckName, status: 'warn', detail: 'broken — fix it', required: false }]);
    }
  });

  it('shows a status from a newer worker instead of dropping it', () => {
    const rows = workerDependencyChecks([
      { dependency: 'future_dependency', kind: 'future_kind', message: 'something new is missing', remediation: 'install it' },
    ]);

    expect(rows).toEqual([
      { name: 'future_dependency (future_kind)', status: 'warn', detail: 'something new is missing — install it', required: false },
    ]);
  });

  it('returns no checks when worker dependencies are healthy', async () => {
    workerReportingDependencies({ degraded: false, statuses: [] });
    expect(await probeWorkerDependencies(WORKER_URL, true)).toEqual([]);
  });

  it('returns no checks when worker endpoint errors or fails', async () => {
    workerReportingDependencies({}, 500);
    expect(await probeWorkerDependencies(WORKER_URL, true)).toEqual([]);

    fetchSpy?.mockImplementation(async () => { throw new Error('network down'); });
    expect(await probeWorkerDependencies(WORKER_URL, true)).toEqual([]);
  });
});

describe('npx doctor single /api/admin/doctor read', () => {
  beforeEach(() => {
    requestedUrls = [];
    fetchSpy = spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = null;
  });

  it('reads both health blocks from one request', async () => {
    fetchSpy?.mockImplementation(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({
        health: {
          chroma: chromaState(),
          dependencies: { degraded: true, statuses: [{ dependency: 'claude_cli', kind: 'missing', message: 'not found' }] },
        },
      }), { status: 200 });
    });

    const checks = await workerDoctorHealthChecks(WORKER_URL, true, true);

    expect(requestedUrls).toEqual([`${WORKER_URL}/api/admin/doctor`]);
    expect(checks.chroma.some(row => row.name === 'Chroma child exits')).toBe(true);
    expect(checks.dependencies.length).toBeGreaterThan(0);
  });

  it('keeps the Chroma rows when the dependencies block is malformed', async () => {
    fetchSpy?.mockImplementation(async () => new Response(JSON.stringify({
      health: {
        chroma: chromaState(),
        dependencies: { degraded: true, statuses: [null] },
      },
    }), { status: 200 }));

    const checks = await workerDoctorHealthChecks(WORKER_URL, true, true);
    expect(checks.chroma.some(row => row.name === 'Chroma child exits')).toBe(true);
    expect(checks.dependencies).toEqual([]);

    expect(await probeWorkerDependencies(WORKER_URL)).toEqual([]);
  });
});

describe('databaseFileCheck', () => {
  it('derives its steady-state WAL size from the worker journal_size_limit', async () => {
    const { SQLITE_JOURNAL_SIZE_LIMIT_BYTES } = await import('../../src/services/sqlite/connection.js');
    expect(DATABASE_WAL_STEADY_STATE_BYTES).toBe(SQLITE_JOURNAL_SIZE_LIMIT_BYTES);
  });

  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cm-doctor-db-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a database the worker has not created yet as informational', () => {
    const row = databaseFileCheck(join(root, 'missing.db'));
    expect(row.status).toBe('ok');
    expect(row.detail).toContain('not created yet');
  });

  it('reports the database, its WAL and its SHM file', () => {
    const db = join(root, 'claude-mem.db');
    writeFileSync(db, Buffer.alloc(2048));
    writeFileSync(`${db}-wal`, Buffer.alloc(1024));
    writeFileSync(`${db}-shm`, Buffer.alloc(32));

    const row = databaseFileCheck(db, 10 * 1024 * 1024);
    expect(row.status).toBe('ok');
    expect(row.detail).toContain('2.0 KiB database');
    expect(row.detail).toContain('1.0 KiB WAL');
    expect(row.detail).toContain('SHM present');
  });

  it('warns when the WAL is past the threshold', () => {
    const db = join(root, 'claude-mem.db');
    writeFileSync(db, Buffer.alloc(64));
    writeFileSync(`${db}-wal`, Buffer.alloc(64));

    const row = databaseFileCheck(db, 63);
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('has not checkpointed');
  });

  it('names a lone SHM sidecar without a WAL', () => {
    const db = join(root, 'claude-mem.db');
    writeFileSync(db, Buffer.alloc(64));
    writeFileSync(`${db}-shm`, Buffer.alloc(32));

    const row = databaseFileCheck(db);
    expect(row.detail).toContain('SHM without WAL');
  });
});

/**
 * The Host model row is printed by runDoctorCommand itself, from the shared
 * diagnosis. Settings, the host config lookup and every network probe are
 * isolated, so only the row wiring is under test. The statuses come from the
 * one exported Record, never from a list copied into this file.
 */
describe('npx doctor Host model row', () => {
  const scratchRoot = join(import.meta.dir, '..', '..', '.scratch', 'test-runs');
  const ANSI_STYLE = /\x1b\[[0-9;]*m/g;
  const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'PATH', 'CLAUDE_PLUGIN_ROOT', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const;

  let claudeConfigDirectory: string;
  let savedEnv: Record<string, string | undefined>;
  let savedExitCode: number | undefined;
  let hostModelSettings: ReturnType<typeof SettingsDefaultsManager.getAllDefaults>;

  beforeEach(() => {
    mkdirSync(scratchRoot, { recursive: true });
    claudeConfigDirectory = mkdtempSync(join(scratchRoot, 'doctor-host-model-'));
    savedEnv = {};
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDirectory;
    process.env.PATH = '/usr/bin:/bin';
    delete process.env.CLAUDE_PLUGIN_ROOT;
    process.env.OPENCODE_CONFIG = join(claudeConfigDirectory, 'no-host-config.json');
    process.env.OPENCODE_CONFIG_DIR = join(claudeConfigDirectory, 'opencode');
    process.env.XDG_CONFIG_HOME = claudeConfigDirectory;

    spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 503 }));
    spyOn(workerUtils, 'resolvePluginRoot').mockReturnValue(null);
    // A hosted preset gives the diagnosis a real fallback model, as in a live
    // install; the 'custom' default would leave that field blank.
    hostModelSettings = {
      ...SettingsDefaultsManager.getAllDefaults(),
      CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'nvidia-nim',
    };
    spyOn(SettingsDefaultsManager, 'loadFromFile').mockImplementation(() => hostModelSettings);
  });

  afterEach(() => {
    mock.restore();
    for (const key of ENV_KEYS) {
      const previous = savedEnv[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    process.exitCode = savedExitCode ?? 0;
    rmSync(claudeConfigDirectory, { recursive: true, force: true });
  });

  async function doctorOutputLines(): Promise<string[]> {
    const { runDoctorCommand } = await import('../../src/npx-cli/commands/doctor.js');
    const pathsModule = await import('../../src/npx-cli/utils/paths.js');
    spyOn(pathsModule, 'readPluginVersion').mockReturnValue('0.0.0-test');
    spyOn(process, 'exit').mockImplementation((() => { throw new Error('doctor exited'); }) as never);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    savedExitCode = process.exitCode;
    try {
      await runDoctorCommand().catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'doctor exited') throw error;
      });
    } finally {
      process.exitCode = savedExitCode ?? 0;
    }
    return log.mock.calls.map(call => call.map(String).join(' ')).join('\n').replace(ANSI_STYLE, '').split('\n');
  }

  for (const status of Object.keys(HOST_MODEL_STATUS_WORDS) as HostModelStatus[]) {
    it(`host-model-doctor-lines: prints ${status} with the Record's check and the exact diagnosis`, async () => {
      const diagnostic: HostModelDiagnostic = {
        status,
        line: `host model: ${status} diagnostic line`,
      };
      spyOn(hostDiagnosis, 'diagnoseHostModel').mockReturnValue(diagnostic);

      const output = await doctorOutputLines();
      const icon = HOST_MODEL_STATUS_WORDS[status].check === 'ok' ? '✓' : '!';
      const expected = `  ${icon} ${'Host model'.padEnd(22)} ${diagnostic.line}`;
      const row = output.find(line => line.includes(' Host model '));
      expect(row).toBe(expected);
    });
  }

  it('passes the doctor settings and a fallback model to the shared diagnosis', async () => {
    const diagnose = spyOn(hostDiagnosis, 'diagnoseHostModel').mockReturnValue({
      status: 'off',
      line: 'host model: off',
    });

    await doctorOutputLines();

    expect(diagnose).toHaveBeenCalledTimes(1);
    const input = diagnose.mock.calls[0][0] as { settings: { CLAUDE_MEM_OPENAI_COMPAT_MODEL_FROM_HOST: string }; fallbackModel: string };
    expect(input.settings.CLAUDE_MEM_OPENAI_COMPAT_MODEL_FROM_HOST).toBe('false');
    expect(input.fallbackModel.length).toBeGreaterThan(0);
  });

  it('none-is-not-a-refusal-in-doctor: a disabled default is not blamed on the endpoint', async () => {
    hostModelSettings = {
      ...hostModelSettings,
      CLAUDE_MEM_OPENAI_COMPAT_MODEL_FROM_HOST: 'true',
      CLAUDE_MEM_OPENAI_COMPAT_DEFAULT_MODEL: 'none',
    };

    const output = await doctorOutputLines();
    const row = output.find(line => line.includes(' Host model '));
    expect(row).toBeDefined();
    expect(row).toContain('no model');
    expect(row).not.toContain('refused');
  });

  /** Greptile P2: doctor must name the model the worker actually sends. */
  const writeUsableHost = (): void => {
    writeFileSync(process.env.OPENCODE_CONFIG!, JSON.stringify({
      model: 'host/main',
      provider: { host: { models: { main: { modelID: 'endpoint-main' } } } },
    }));
  };
  const noneSettings = (apiKey: string) => ({
    ...hostModelSettings,
    CLAUDE_MEM_PROVIDER: 'openai-compatible',
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'custom',
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: 'https://custom.example.com/v1',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: apiKey,
    CLAUDE_MEM_OPENAI_COMPAT_MODEL: '',
    CLAUDE_MEM_OPENAI_COMPAT_MODEL_FROM_HOST: 'true',
    CLAUDE_MEM_OPENAI_COMPAT_DEFAULT_MODEL: 'none',
  });
  const providerRow = async (): Promise<string> => {
    const output = await doctorOutputLines();
    const row = output.find(line => line.includes(' Observer provider '));
    expect(row).toBeDefined();
    return row!;
  };

  it('none-with-usable-host-model-does-not-claim-capture-stopped', async () => {
    writeUsableHost();
    hostModelSettings = noneSettings('fixture-key');

    const row = await providerRow();
    expect(row).toContain('endpoint-main');
    expect(row).toContain('host model');
    expect(row).not.toContain('stops without sending');
    expect(row).not.toContain('no model is configured');
  });

  it('none-with-missing-key-names-the-key-remedy', async () => {
    writeUsableHost();
    hostModelSettings = noneSettings('');

    const row = await providerRow();
    expect(row).toContain('CLAUDE_MEM_OPENAI_COMPAT_API_KEY');
    expect(row).toContain('OPENAI_COMPAT_API_KEY');
    expect(row).not.toContain('stops without sending');
    expect(row).not.toContain('no model is configured');
  });

  it('none-without-any-model-still-reports-the-stop', async () => {
    // No host config file was written: the disable sentinel is the only state.
    hostModelSettings = { ...noneSettings('fixture-key'), CLAUDE_MEM_OPENAI_COMPAT_MODEL_FROM_HOST: 'false' };

    const row = await providerRow();
    expect(row).toContain('stops without sending');
    expect(row).toContain('CLAUDE_MEM_OPENAI_COMPAT_MODEL');
  });
});
