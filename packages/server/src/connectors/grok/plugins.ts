import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { claudePluginsDir, grokHome } from '../../settings.js';
import { isReadableRepoConfig, readJsonFile } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { contains, readRepoConfig } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';
import {
  claudeInstalls,
  claudePluginDirs,
  claudeSwitches,
  grokConfigPath,
  homePluginConfig,
  listsIn,
  pluginDirsIn,
  pluginPathsIn,
  type PluginLists,
} from './plugin-config.js';

type PluginScope = 'user' | 'config' | 'project';

export interface GrokPlugin {
  root: string;
  plugin: SkillPlugin;
  manifest: Record<string, unknown>;
  manifestPath: string;
  enabled: boolean;
  // Claude Code installed it for one project only.
  projectOnly?: boolean;
}

interface Candidate {
  root: string;
  scope: PluginScope;
  // How Claude Code's list of installs names it, over what the manifest says.
  installedAs?: SkillPlugin;
  projectOnly?: boolean;
}

type IsOn = (candidate: Candidate, name: string) => boolean;

const MANIFESTS = ['plugin.json', '.grok-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];
const CONTENTS = ['skills', 'commands', 'agents', 'hooks/hooks.json', '.mcp.json', '.lsp.json'];

// The native call: the other one takes longer with every level, which a repository can nest hundreds deep.
export function realpathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

const MAX_VERSION_LENGTH = 100;
const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

type ManifestReader = (path: string) => Record<string, unknown>;

// Good for one scan: the plugins of a repository can all link their manifest to one large file.
function manifestReader(): ManifestReader {
  const read = new Map<string, Record<string, unknown>>();
  return (path) => {
    const real = realpathOrNull(path) ?? path;
    const manifest = read.get(real) ?? rec(readJsonFile(path));
    read.set(real, manifest);
    return manifest;
  };
}

// Undefined for a directory from which Grok loads no plugin.
function identify(
  root: string,
  readManifest: ManifestReader,
): Pick<GrokPlugin, 'plugin' | 'manifest' | 'manifestPath'> | undefined {
  const manifestPath = MANIFESTS.map((m) => join(root, m)).find(isReadableRepoConfig);
  if (!manifestPath && !CONTENTS.some((f) => existsSync(join(root, f)))) return undefined;
  const manifest = manifestPath ? readManifest(manifestPath) : {};
  const name = manifestPath
    ? str(manifest.name)
    : basename(root).toLowerCase().replace(/[^a-z0-9-]/gu, '-').replace(/^-+|-+$/g, '');
  if (!PLUGIN_NAME.test(name)) return undefined;
  const version = str(manifest.version);
  // Every skill, server and hook of the plugin repeats it, so a long one would multiply.
  const shown = version !== '' && version.length <= MAX_VERSION_LENGTH ? { version } : {};
  return { plugin: { name, ...shown }, manifest, manifestPath: manifestPath ?? root };
}

// A list names a plugin or gives its ID, which Grok builds from the real path.
function isListed(list: ReadonlySet<string>, scope: PluginScope, root: string, name: string): boolean {
  if (list.has(name)) return true;
  if (![...list].some((id) => id.startsWith(`${scope}/`) && id.endsWith(`/${name}`))) return false;
  const hash = createHash('sha256').update(resolveReal(root)).digest('hex').slice(0, 8);
  return list.has(`${scope}/${hash}/${name}`);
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

// Grok loads one plugin per name, the first in this order.
function onePerName(candidates: readonly Candidate[], isOn: IsOn, before: readonly GrokPlugin[] = []): GrokPlugin[] {
  const roots = new Set(before.map((p) => realpathOrNull(p.root)));
  const names = new Set(before.map((p) => p.plugin.name));
  const readManifest = manifestReader();
  const out: GrokPlugin[] = [];
  for (const candidate of candidates) {
    const { root, installedAs, projectOnly } = candidate;
    const real = realpathOrNull(root);
    if (real === null || roots.has(real)) continue;
    const found = identify(root, readManifest);
    const plugin = installedAs ?? found?.plugin;
    if (!found || !plugin || names.has(plugin.name)) continue;
    roots.add(real);
    names.add(plugin.name);
    out.push({ ...found, root, plugin, enabled: isOn(candidate, plugin.name), ...(projectOnly ? { projectOnly } : {}) });
  }
  return out;
}

// `repository` holds the lists of the project's own config and what they may turn on.
function switches(repository?: PluginLists & { root: string }): IsOn {
  const own = homePluginConfig();
  const claude = claudeSwitches();
  const home = realpathOrNull(homedir());
  const isIn = (outer: string | null, root: string): boolean => {
    const real = realpathOrNull(root);
    return outer !== null && real !== null && contains(outer, real);
  };
  return ({ root, scope }, name) => {
    const listed = (list: ReadonlySet<string>): boolean => isListed(list, scope, root, name);
    // Grok trusts no configured path outside the home directory, so it loads nothing from there.
    if (scope === 'config' && !isIn(home, root)) return false;
    if (listed(own.disabled) || (repository && listed(repository.disabled))) return false;
    // Only a name in the user's own list outranks a `false` of Claude Code, an ID does not.
    if (own.enabled.has(name)) return true;
    const byClaude = claude.get(name);
    if (byClaude !== undefined) return byClaude;
    if (scope === 'config' || listed(own.enabled)) return true;
    // A repository can turn on only the plugins it keeps itself.
    return scope === 'project' && !!repository && listed(repository.enabled) && isIn(realpathOrNull(repository.root), root);
  };
}

export function grokHomePlugins(): GrokPlugin[] {
  const user = [...pluginDirsIn(join(grokHome(), 'plugins')), ...claudePluginDirs()];
  const installs = claudeInstalls().map(({ plugin, ...install }) => ({ ...install, installedAs: plugin }));
  const candidates: Candidate[] = [
    ...user.map((root) => ({ root, scope: 'user' as const })),
    ...installs.map((install) => ({ ...install, scope: 'user' as const })),
    ...installedDirs().map((root) => ({ root, scope: 'user' as const })),
    ...homePluginConfig().paths.map((root) => ({ root, scope: 'config' as const })),
  ];
  return onePerName(candidates, switches());
}

// Every plugin costs a few file reads, and git stores a file that many of them hold only once.
const MAX_REPO_PLUGINS = 200;

// Whoever wrote the repository wrote these: a path elsewhere, such as a network mount that hangs, is not even looked at.
function repoPathDirs(projectDir: string, plugins: Record<string, unknown>, limit: number): string[] {
  return pluginPathsIn(plugins)
    .slice(0, limit)
    .map((path) => resolve(projectDir, path))
    .filter((path) => contains(projectDir, path) || contains(homedir(), path));
}

export function grokRepoPlugins(projectDir: string): GrokPlugin[] {
  // With the home directory indexed as a project, its folders belong to the agents installed there.
  const homeDirs = [join(grokHome(), 'plugins'), claudePluginsDir()].map(realpathOrNull);
  const kept = ['.grok', '.claude']
    .map((agent) => join(projectDir, agent, 'plugins'))
    .filter((dir) => !homeDirs.includes(realpathOrNull(dir)))
    .flatMap(pluginDirsIn)
    .slice(0, MAX_REPO_PLUGINS);
  const configPath = join(projectDir, '.grok', 'config.toml');
  const config = realpathOrNull(configPath) === realpathOrNull(grokConfigPath()) ? {} : rec(readRepoConfig(configPath).plugins);
  const configured = repoPathDirs(projectDir, config, MAX_REPO_PLUGINS - kept.length);
  if (kept.length + configured.length === 0) return [];

  const isOn = switches({ ...listsIn(config), root: projectDir });
  const inFolders = onePerName(kept.map((root) => ({ root, scope: 'project' })), isOn);
  if (configured.length === 0) return inFolders;
  const before = [...inFolders, ...grokHomePlugins()];
  return [...inFolders, ...onePerName(configured.map((root) => ({ root, scope: 'config' })), isOn, before)];
}
