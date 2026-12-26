#!/usr/bin/env python3
"""Refresh the claude-mem fork marketplace and both local plugin installs."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tomllib
import urllib.request

HOME = Path.home()
DATA = HOME / '.claude-mem'
CLAUDE = '/opt/homebrew/bin/claude'
CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
MARKETPLACE = HOME / '.claude/plugins/marketplaces/thedotmack-aramb'
KNOWN_MARKETPLACES = HOME / '.claude/plugins/known_marketplaces.json'
CLAUDE_SETTINGS = HOME / '.claude/settings.json'
EXPECTED = {'source': 'github', 'repo': 'aramb-dev/claude-mem', 'ref': 'aramb/openrouter-batching'}
REPO = Path(__file__).resolve().parent.parent
CACHE = HOME / '.claude/plugins/cache/thedotmack/claude-mem'
# Antigravity CLI (`agy`) keeps its hooks in its own file, not in the Claude
# Code plugin cache, so every fork release must rewrite it.
ANTIGRAVITY_HOOKS = HOME / '.gemini/config/hooks.json'
ANTIGRAVITY_MCP = [HOME / '.gemini/antigravity/mcp_config.json', HOME / '.gemini/config/mcp_config.json']
os.environ['PATH'] = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:' + os.environ.get('PATH', '')


def run(*command, env=None):
    result = subprocess.run(command, text=True, capture_output=True, timeout=300, env=env)
    if result.returncode:
        raise RuntimeError(f'{command[1]} failed ({result.returncode}): {result.stderr.strip()[-500:]}')
    print(result.stdout.strip(), flush=True)


def is_idle():
    with urllib.request.urlopen('http://127.0.0.1:37701/api/processing-status', timeout=3) as response:
        status = json.load(response)
    return status.get('isProcessing') is False and status.get('queueDepth') == 0


def competing_update_is_on(known, home=HOME):
    """True when Claude Code would also background-update the fork marketplace.

    Two of Claude Code's own switches can turn that on: `autoUpdate` on the
    marketplace in its registry, and `autoUpdate` on the same marketplace under
    `extraKnownMarketplaces` in its settings. Anything but an explicit false in
    the registry counts as on, so a missing switch is refused too, as the old
    guard refused a missing CLAUDE_MEM_AUTO_UPDATE.

    This reads Claude Code's files, not claude-mem's settings: claude-mem no
    longer knows the CLAUDE_MEM_AUTO_UPDATE key the guard used to require.
    """
    if known.get('autoUpdate') is not False:
        return True
    settings = home / '.claude/settings.json'
    if not settings.exists():
        return False
    try:
        marketplaces = json.loads(settings.read_text()).get('extraKnownMarketplaces', {})
    except (OSError, ValueError) as error:
        raise RuntimeError(f'Cannot read {settings} to check its marketplace update switch: {error}')
    entry = marketplaces.get('thedotmack') if isinstance(marketplaces, dict) else None
    return isinstance(entry, dict) and entry.get('autoUpdate') is True


def files_in(path):
    files = {}
    for directory, dirs, names in os.walk(path, followlinks=False):
        if Path(directory) == path and '.in_use' in dirs:
            dirs.remove('.in_use')
        for name in sorted(dirs + names):
            item = Path(directory) / name
            relative = item.relative_to(path)
            if str(relative) == '.in_use':
                continue
            if item.is_symlink():
                files[str(relative)] = ('link', os.readlink(item))
            elif item.is_file():
                files[str(relative)] = ('file', hashlib.sha256(item.read_bytes()).hexdigest())
    return files


def share_install(version):
    if not re.fullmatch(r'[0-9A-Za-z.+-]+', version):
        raise RuntimeError('Unsafe plugin version')
    claude = HOME / '.claude/plugins/cache/thedotmack/claude-mem' / version
    codex = HOME / '.codex/plugins/cache/claude-mem-local/claude-mem' / version
    if not codex.exists():
        run(CODEX, 'plugin', 'add', 'claude-mem@claude-mem-local', '--json')
    if codex.is_symlink() and codex.resolve() == claude.resolve():
        return
    if not claude.is_dir() or not codex.is_dir() or codex.is_symlink() or files_in(claude) != files_in(codex):
        raise RuntimeError('Plugin copies differ; leaving both intact for review')
    temporary = codex.with_name(codex.name + '.consolidating')
    if temporary.exists():
        raise RuntimeError('Unfinished consolidation requires review')
    codex.rename(temporary)
    try:
        codex.symlink_to(claude, target_is_directory=True)
        if codex.resolve() != claude.resolve():
            raise RuntimeError('Shared install link does not resolve')
    except Exception:
        if codex.is_symlink():
            codex.unlink()
        temporary.rename(codex)
        raise
    shutil.rmtree(temporary)
    print(f'Codex and Claude Code share {version}.', flush=True)


def missing_dependencies(plugin):
    declared = json.loads((plugin / 'package.json').read_text()).get('dependencies', {})
    return [name for name in declared if not (plugin / 'node_modules' / name / 'package.json').is_file()]


def install_dependencies(plugin):
    """Install the plugin's packages, which `claude plugin update` leaves out.

    Claude Code does not run the Setup hook on an update, so without this every
    release starts with a worker that cannot load. Run it after share_install,
    which compares the two copies as they were released.
    """
    if not missing_dependencies(plugin):
        return
    # version-check.js needs node, not bun (see its note on cached lookups). It
    # always exits 0, so the packages are checked again here.
    node = shutil.which('node')
    if not node:
        raise RuntimeError('Node not found; cannot install the plugin dependencies')
    run(node, str(plugin / 'scripts/version-check.js'), env=dict(os.environ, CLAUDE_PLUGIN_ROOT=str(plugin)))
    missing = missing_dependencies(plugin)
    if missing:
        raise RuntimeError(f'Plugin dependencies are still missing: {", ".join(missing[:5])}')
    print(f'Plugin dependencies installed in {plugin}.', flush=True)


def bun_path():
    for candidate in (HOME / '.bun/bin/bun', Path('/opt/homebrew/bin/bun'), Path('/usr/local/bin/bun')):
        if candidate.is_file():
            return str(candidate)
    raise RuntimeError('Bun not found; cannot re-point the Antigravity hooks')


def hooks_register_claude_mem(config):
    """True when an Antigravity hooks.json still carries claude-mem's hooks.

    New files name the hook at the top level. Older files list event names,
    wrap the handlers in {matcher, hooks} groups and name the handler, so both
    shapes are checked.
    """
    if not isinstance(config, dict):
        return False
    if config.get('claude-mem'):
        return True
    for groups in config.values():
        for group in groups if isinstance(groups, list) else []:
            hooks = group.get('hooks') if isinstance(group, dict) else None
            for hook in hooks if isinstance(hooks, list) else []:
                if not isinstance(hook, dict):
                    continue
                if hook.get('name') == 'claude-mem' or 'claude-mem' in str(hook.get('command', '')):
                    return True
    return False


def antigravity_is_installed(path=ANTIGRAVITY_HOOKS):
    """True only while claude-mem's hooks are registered in the agy config.

    The file existing is not enough: `claude-mem antigravity-cli uninstall`
    removes our hooks and writes the cleaned file back, so a later update must
    not read that file as consent to install again.
    """
    if not path.exists():
        return False
    try:
        config = json.loads(path.read_text().lstrip('\ufeff'))
    except (OSError, ValueError):
        print(f'Cannot read {path}; leaving the Antigravity integration alone.', flush=True)
        return False
    return hooks_register_claude_mem(config)


def repoint_antigravity(version):
    # Nothing to do on a machine that never installed the agy integration, or
    # one where the user has since removed it.
    if not antigravity_is_installed():
        return
    plugin = CACHE / version
    worker = plugin / 'scripts/worker-service.cjs'
    mcp_server = plugin / 'scripts/mcp-server.cjs'
    if not worker.is_file() or not mcp_server.is_file():
        raise RuntimeError(f'Fork build {version} is missing the worker or MCP server')
    # The installer bakes absolute paths from CLAUDE_PLUGIN_ROOT (install-paths.ts),
    # so pointing it at the new cache keeps agy on the released fork build.
    env = dict(os.environ, CLAUDE_PLUGIN_ROOT=str(plugin))
    run(bun_path(), str(REPO / 'src/npx-cli/index.ts'), 'antigravity-cli', 'install', env=env)
    if str(worker) not in ANTIGRAVITY_HOOKS.read_text():
        raise RuntimeError('Antigravity hooks do not point at the new fork build')
    for path in ANTIGRAVITY_MCP:
        if path.exists() and str(mcp_server) not in path.read_text():
            raise RuntimeError(f'Antigravity MCP config does not point at the new fork build: {path}')
    print(f'Antigravity hooks and MCP point at {version}.', flush=True)


def main():
    known = json.loads(KNOWN_MARKETPLACES.read_text())['thedotmack']
    if known.get('source') != EXPECTED or Path(known.get('installLocation', '')) != MARKETPLACE:
        raise RuntimeError('Marketplace no longer matches the configured fork; refusing to update')
    if competing_update_is_on(known):
        raise RuntimeError(
            'Claude Code would also update the thedotmack marketplace; set its autoUpdate to false '
            f'in {KNOWN_MARKETPLACES} and in {CLAUDE_SETTINGS} before the fork updater runs')
    try:
        settings = json.loads((DATA / 'settings.json').read_text())
    except (OSError, ValueError):
        settings = {}
    env = settings.get('env', settings) if isinstance(settings, dict) else {}
    if isinstance(env, dict) and 'CLAUDE_MEM_AUTO_UPDATE' in env:
        print('Note: CLAUDE_MEM_AUTO_UPDATE in settings.json is inert; delete it when convenient.', flush=True)
    with (HOME / '.codex/config.toml').open('rb') as config:
        codex_marketplace = tomllib.load(config).get('marketplaces', {}).get('claude-mem-local', {})
    if codex_marketplace.get('source_type') != 'local' or Path(codex_marketplace.get('source', '')) != MARKETPLACE:
        raise RuntimeError('Codex marketplace no longer points to the fork; refusing to update')
    if not is_idle():
        print('Observer is busy; update deferred.', flush=True)
        return
    run(CLAUDE, 'plugin', 'marketplace', 'update', 'thedotmack', '--json')
    if not is_idle():
        print('Observer became busy; installation deferred.', flush=True)
        return
    run(CLAUDE, 'plugin', 'update', 'claude-mem@thedotmack', '--json')
    version = json.loads((MARKETPLACE / 'plugin/package.json').read_text())['version']
    share_install(version)
    install_dependencies(CACHE / version)
    repoint_antigravity(version)


if __name__ == '__main__':
    try:
        DATA.mkdir(mode=0o700, exist_ok=True)
        with (DATA / 'aramb-fork-updater.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print('Another fork update is running.', flush=True)
                sys.exit(0)
            main()
    except Exception as error:
        print(f'Fork update failed: {error}', file=sys.stderr, flush=True)
        sys.exit(1)
