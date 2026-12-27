import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { expandHome } from '../../config.js';
import { claudePluginsDir, grokHome } from '../../settings.js';
import { isReadableRepoConfig, readJsonFile, readTomlFile, subdirsOf } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { contains, readRepoConfig } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';

type PluginScope = 'user' | 'config' | 'project';

export interface GrokPlugin {
  root: string;
  name: string;
  enabled: boolean;
}

interface PluginLists {
  enabled: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
}

const NAME_MANIFESTS = ['plugin.json', '.grok-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];
const CONTENTS = ['skills', 'commands', 'agents', 'hooks/hooks.json', '.mcp.json', '.lsp.json'];

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string');

const configPath = (): string => join(grokHome(), 'config.toml');

export function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

// The name that Grok's lists use; undefined for a directory from which Grok loads no plugin.
function pluginName(root: string): string | undefined {
  const manifest = NAME_MANIFESTS.map((m) => join(root, m)).find(isReadableRepoConfig);
  if (!manifest && !CONTENTS.some((f) => existsSync(join(root, f)))) return undefined;
  const name = manifest
    ? str(rec(readJsonFile(manifest)).name)
    : basename(root).toLowerCase().replace(/[^a-z0-9-]/gu, '-').replace(/^-+|-+$/g, '');
  return PLUGIN_NAME.test(name) ? name : undefined;
}

function listsIn(config: Record<string, unknown>): PluginLists {
  const { enabled, disabled } = rec(config.plugins);
  return { enabled: new Set(strings(enabled)), disabled: new Set(strings(disabled)) };
}

// A list names a plugin or gives its ID, which Grok builds from the real path.
function isListed(list: ReadonlySet<string>, scope: PluginScope, root: string, name: string): boolean {
  const hash = createHash('sha256').update(resolveReal(root)).digest('hex').slice(0, 8);
  return list.has(name) || list.has(`${scope}/${hash}/${name}`);
}

function pluginDirsIn(dir: string): string[] {
  return subdirsOf(dir)
    .filter((name) => name !== 'marketplaces')
    .map((name) => join(dir, name));
}

// Grok loads only what its registry names, not every folder kept there.
function installedDirs(): string[] {
  const registry = rec(readJsonFile(join(grokHome(), 'installed-plugins', 'registry.json')));
  return Object.entries(rec(registry.repos))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([, repo]) => {
      const { path, plugins } = rec(repo);
      return isAbsolute(str(path)) ? Object.values(rec(plugins)).map((p) => join(str(path), str(rec(p).subdir))) : [];
    });
}

function configuredDirs(config: Record<string, unknown>): string[] {
  return strings(rec(config.plugins).paths)
    .map((path) => expandHome(path.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, '~')))
    .filter((path) => isAbsolute(path))
    .map((path) => resolve(path));
}

// Grok loads one plugin per name, the first in this order.
function onePerName(
  dirs: ReadonlyArray<{ root: string; scope: PluginScope }>,
  isOn: (plugin: { root: string; scope: PluginScope; name: string }) => boolean,
): GrokPlugin[] {
  const roots = new Set<string>();
  const names = new Set<string>();
  const out: GrokPlugin[] = [];
  for (const { root, scope } of dirs) {
    const real = resolveReal(root);
    const name = pluginName(root);
    if (name === undefined || roots.has(real) || names.has(name)) continue;
    roots.add(real);
    names.add(name);
    out.push({ root, name, enabled: isOn({ root, scope, name }) });
  }
  return out;
}

export function grokHomePlugins(): GrokPlugin[] {
  const config = rec(readTomlFile(configPath()));
  const { enabled, disabled } = listsIn(config);
  const home = resolveReal(homedir());
  const dirs = [
    ...[...pluginDirsIn(join(grokHome(), 'plugins')), ...installedDirs()].map((root) => ({ root, scope: 'user' as const })),
    ...configuredDirs(config).map((root) => ({ root, scope: 'config' as const })),
  ];
  return onePerName(dirs, ({ root, scope, name }) => {
    // Grok trusts no configured path outside the home directory, so it loads nothing from there.
    const on = scope === 'user' ? isListed(enabled, scope, root, name) : contains(home, resolveReal(root));
    return on && !isListed(disabled, scope, root, name);
  });
}

export function grokRepoPlugins(projectDir: string): GrokPlugin[] {
  // With the home directory indexed as a project, its folders belong to the agents installed there.
  const homeDirs = [join(grokHome(), 'plugins'), claudePluginsDir()].map(realpathOrNull);
  const dirs = ['.grok', '.claude']
    .map((agent) => join(projectDir, agent, 'plugins'))
    .filter((dir) => !homeDirs.includes(realpathOrNull(dir)))
    .flatMap(pluginDirsIn)
    .map((root) => ({ root, scope: 'project' as const }));
  if (dirs.length === 0) return [];
  const own = listsIn(rec(readTomlFile(configPath())));
  const repo = listsIn(readRepoConfig(join(projectDir, '.grok', 'config.toml')));
  const project = resolveReal(projectDir);
  return onePerName(dirs, ({ root, scope, name }) => {
    const listed = (list: ReadonlySet<string>): boolean => isListed(list, scope, root, name);
    // A repository can turn on only the plugins it keeps itself.
    const on = listed(own.enabled) || (listed(repo.enabled) && contains(project, resolveReal(root)));
    return on && !listed(own.disabled) && !listed(repo.disabled);
  });
}
