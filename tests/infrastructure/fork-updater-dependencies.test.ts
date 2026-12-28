import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const updaterPath = path.resolve(import.meta.dir, '../../scripts/aramb-fork-updater.py');
// The updater imports tomllib (Python 3.11) and fcntl (POSIX).
const pythonCanRunUpdater = spawnSync('python3', ['-c', 'import tomllib, fcntl']).status === 0;

/** Runs the updater's install_dependencies on a plugin whose version-check.js is `versionCheckBody`. */
function installDependencies(versionCheckBody: string, alreadyInstalled = false) {
  const plugin = mkdtempSync(path.join(tmpdir(), 'fork-updater-'));
  try {
    mkdirSync(path.join(plugin, 'scripts'));
    writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ dependencies: { '@scope/dep': '1' } }));
    writeFileSync(path.join(plugin, 'scripts', 'version-check.js'), versionCheckBody);
    if (alreadyInstalled) {
      mkdirSync(path.join(plugin, 'node_modules/@scope/dep'), { recursive: true });
      writeFileSync(path.join(plugin, 'node_modules/@scope/dep/package.json'), '{}');
    }
    return spawnSync('python3', ['-B', '-c', [
      'import importlib.util, pathlib, sys',
      'spec = importlib.util.spec_from_file_location("updater", sys.argv[1])',
      'updater = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(updater)',
      'updater.install_dependencies(pathlib.Path(sys.argv[2]))',
    ].join('\n'), updaterPath, plugin], { encoding: 'utf-8' });
  } finally {
    rmSync(plugin, { recursive: true, force: true });
  }
}

describe.skipIf(!pythonCanRunUpdater)('fork updater plugin dependencies', () => {
  it('installs missing packages with the plugin\'s own version-check.js', () => {
    const run = installDependencies(`
      const fs = require('fs');
      const dep = process.env.CLAUDE_PLUGIN_ROOT + '/node_modules/@scope/dep';
      fs.mkdirSync(dep, { recursive: true });
      fs.writeFileSync(dep + '/package.json', '{}');
    `);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Plugin dependencies installed');
  });

  it('fails when version-check.js exits 0 without installing them', () => {
    const run = installDependencies('process.exit(0)');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Plugin dependencies are still missing: @scope/dep');
  });

  it('does nothing when the packages are already there', () => {
    const run = installDependencies('process.exit(1)', true);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });
});
