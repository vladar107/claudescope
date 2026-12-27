import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { grokHome } from '../../settings.js';
import { rec, str } from '../json.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, isReadableRepoConfig, readJsonFile, readTomlFile, subdirsOf } from '../extensions/config-files.js';
import { readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { readPluginBundle, type PluginBundle } from '../extensions/plugin-bundle.js';
import {
  pluginSwitches,
  projectPluginToggles,
  type PluginToggle,
  type ToggleOptions,
} from '../extensions/plugin-toggles.js';
import { projectHookDir, projectHooksIn, projectMcpJson, projectMcpKey } from '../project-extensions.js';

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

const NAME_MANIFESTS = ['plugin.json', '.grok-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];

function declaredName(root: string): string {
  const manifest = NAME_MANIFESTS.map((m) => join(root, m)).find(isReadableRepoConfig);
  return (manifest && str(rec(readJsonFile(manifest)).name)) || basename(root);
}

type PluginScope = 'user' | 'config';

// A switch names a plugin or gives its ID, which Grok builds from the real path.
function isPluginOn(root: string, scope: PluginScope, switches: ReadonlyMap<string, boolean>): boolean {
  const name = declaredName(root);
  const hash = createHash('sha256').update(realpathOrNull(root) ?? root).digest('hex').slice(0, 8);
  const states = [switches.get(name), switches.get(`${scope}/${hash}/${name}`)];
  if (states.includes(false)) return false;
  return scope === 'config' || states.includes(true);
}

function bundles(): PluginBundle[] {
  const home = grokHome();
  const realHome = realpathOrNull(home) ?? home;
  const config = rec(readTomlFile(join(home, 'config.toml')));
  // `disabled` comes last here, so it wins over `enabled`.
  const switches = new Map(namedPlugins(config).map((t) => [t.key, t.enabled]));
  const dirs: Array<{ dir: string; scope: PluginScope }> = subdirsOf(join(home, 'plugins'))
    .filter((n) => n !== 'marketplaces')
    .map((n) => ({ dir: join(home, 'plugins', n), scope: 'user' }));
  const paths = rec(config.plugins).paths;
  if (Array.isArray(paths)) {
    for (const p of paths) {
      if (typeof p !== 'string' || !isAbsolute(p)) continue;
      const real = realpathOrNull(p);
      if (real === null) continue;
      const rel = relative(realHome, real);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) dirs.push({ dir: p, scope: 'config' });
    }
  }
  const seen = new Set<string>();
  return dirs
    .filter(({ dir }) => {
      const real = realpathOrNull(dir) ?? dir;
      if (seen.has(real)) return false;
      seen.add(real);
      return true;
    })
    .map(({ dir, scope }) => readPluginBundle(dir, { name: basename(dir) }, isPluginOn(dir, scope, switches)));
}

function scansMcpsOf(vendor: string): boolean {
  const compat = rec(rec(readTomlFile(join(grokHome(), 'config.toml'))).compat);
  return rec(compat[vendor]).mcps !== false;
}

// Grok looks beside its own home, not in CLAUDE_CONFIG_DIR. `.claude.json` also holds OAuth data: take only this one key.
function compatServers(vendor: string, file: string): McpServerEntry[] {
  // Without this, another agent's servers alone would make Grok look installed.
  if (!existsSync(grokHome()) || !scansMcpsOf(vendor)) return [];
  const path = join(dirname(grokHome()), file);
  return mcpServersFrom(rec(readJsonFile(path)).mcpServers, { scope: 'user', sourcePath: path });
}

export function grokMcpServers(): McpServerEntry[] {
  const path = join(grokHome(), 'config.toml');
  const config = rec(readTomlFile(path));
  const user = mcpServersFrom(config.mcp_servers, { scope: 'user', sourcePath: path });
  const names = new Set(user.map((s) => s.name));
  const compat = [...compatServers('claude', '.claude.json'), ...compatServers('cursor', '.cursor/mcp.json')].filter(
    (s) => !names.has(s.name) && names.add(s.name),
  );
  // `grok mcp disable` can only record a server defined in another file here.
  const off = new Set(Array.isArray(config.disabled_mcp_servers) ? config.disabled_mcp_servers : []);
  return [...user, ...compat, ...bundles().flatMap((b) => b.mcpServers)].map((s) =>
    off.has(s.name) ? { ...s, enabled: false } : s,
  );
}

export function grokProjectMcpServers(projectDir: string): McpServerEntry[] {
  // With the home directory indexed as a project, this file is the one `grokMcpServers` reads.
  const homeCursor = realpathOrNull(join(dirname(grokHome()), '.cursor', 'mcp.json'));
  const readsCursor =
    scansMcpsOf('cursor') &&
    (homeCursor === null || realpathOrNull(join(projectDir, '.cursor', 'mcp.json')) !== homeCursor);
  return [
    ...projectMcpKey(projectDir, ['.grok/config.toml'], 'mcp_servers'),
    ...(scansMcpsOf('claude') ? projectMcpJson(projectDir, ['.mcp.json']) : []),
    ...(readsCursor ? projectMcpJson(projectDir, ['.cursor/mcp.json']) : []),
    ...repoBundles(projectDir).flatMap((b) => b.mcpServers),
  ];
}

export function grokHookEntries(): HookEntry[] {
  const user = filesIn(join(grokHome(), 'hooks'), '.json').flatMap((f) =>
    readClaudeStyleHooksFile(f, { scope: 'user' }),
  );
  return [...user, ...bundles().flatMap((b) => b.hooks)];
}

export function grokPlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

function namedPlugins(config: Record<string, unknown>): PluginToggle[] {
  const { enabled, disabled } = rec(config.plugins);
  const named = (list: unknown, on: boolean): PluginToggle[] =>
    (Array.isArray(list) ? list : []).flatMap((key) => (typeof key === 'string' ? [{ key, enabled: on }] : []));
  return [...named(enabled, true), ...named(disabled, false)];
}

const projectSwitches = (): Omit<ToggleOptions, 'installed'> => ({
  files: ['.grok/config.toml'],
  read: namedPlugins,
  homeConfig: join(grokHome(), 'config.toml'),
});

function installedCopy(name: string): PluginEntry | undefined {
  const root = join(grokHome(), 'plugins', name);
  return realpathOrNull(root) === null ? undefined : readPluginBundle(root, { name }).plugin;
}

// These plugins are kept in the repository itself, so no home row lists what they bring.
function repoBundles(projectDir: string): PluginBundle[] {
  const dir = join(projectDir, '.grok', 'plugins');
  if (realpathOrNull(dir) === realpathOrNull(join(grokHome(), 'plugins'))) return [];
  const switches = new Map(pluginSwitches(projectDir, projectSwitches()).map((s) => [s.name, s.enabled]));
  return subdirsOf(dir)
    .filter((name) => name !== 'marketplaces')
    .map((name) => {
      const enabled = switches.get(name);
      const bundle = readPluginBundle(join(dir, name), { name }, enabled);
      return enabled ? { ...bundle, plugin: { ...bundle.plugin, enabled } } : bundle;
    });
}

export function grokProjectHooks(projectDir: string): HookEntry[] {
  return [
    ...projectHookDir(projectDir, '.grok/hooks'),
    // Grok also runs the hooks in Claude Code's shared repository settings.
    ...projectHooksIn(projectDir, ['.claude/settings.json']),
    ...repoBundles(projectDir).flatMap((b) => b.hooks),
  ];
}

export function grokProjectPlugins(projectDir: string): PluginEntry[] {
  const kept = repoBundles(projectDir).map((b) => b.plugin);
  const keptNames = new Set(kept.map((p) => p.name));
  const switched = projectPluginToggles(projectDir, { ...projectSwitches(), installed: installedCopy });
  return [...kept, ...switched.filter((p) => !keptNames.has(p.name))];
}
