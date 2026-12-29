import { readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { antigravityHome } from '../../settings.js';
import { isReadableRepoConfig, readJsonFile, subdirsOf } from '../extensions/config-files.js';
import { agentPluginHooks, antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import { rec, str } from '../json.js';
import { distinctPaths, manifestPaths } from '../plugin-skills.js';
import { contains, readRepoConfig } from '../project-extensions.js';
import { readSkillDirs, readSkillFile, resolveReal, SKILL_FILE } from '../skill-md.js';
import type { HookEntry, McpServerEntry, PluginEntry, SkillEntry } from '../types.js';
import { registeredDirs, repoRegisteredDirs, repositoryRoot, type RegisteredDirs } from './manifests.js';

const MANIFESTS = ['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'plugin.json'];
const AGENT_PLUGINS_SCHEMA = 'https://agent-plugins.org/';

export interface AntigravityPlugin {
  root: string;
  plugin: SkillPlugin;
  manifest: Record<string, unknown>;
  enabled: boolean;
  // Set for a plugin kept in a repository: the paths its manifest names may not lead out of here.
  repository?: string;
}

// Unlike `subdirsOf` this keeps linked entries: agy installs some plugins as symbolic links.
function pluginDirs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function pluginsAt(roots: string[], states: Record<string, unknown>): AntigravityPlugin[] {
  const out: AntigravityPlugin[] = [];
  for (const root of roots) {
    const name = basename(root);
    const manifestPath = MANIFESTS.map((m) => join(root, m)).find(isReadableRepoConfig);
    if (!manifestPath) continue;
    const manifest = rec(readJsonFile(manifestPath));
    const version = str(manifest.version);
    const state = rec(states[name]).enabled;
    out.push({
      root,
      plugin: { name, ...(version ? { version } : {}) },
      manifest,
      enabled: typeof state === 'boolean' ? state : manifest.disabled !== true,
    });
  }
  return out;
}

function pluginsIn(own: string[], { dirs, hides }: RegisteredDirs): AntigravityPlugin[] {
  const states = rec(rec(readJsonFile(join(antigravityHome(), 'config', 'config.json'))).plugins);
  // agy loads one plugin per name, its own folder first.
  const names = new Set<string>();
  const loaded = pluginsAt([...own.filter((root) => !hides(root)), ...dirs], states).filter(
    ({ plugin }) => !names.has(plugin.name) && names.add(plugin.name),
  );
  // An excluded plugin loads nothing, so it keeps its row the way a disabled one does.
  const excluded = pluginsAt(own.filter(hides), states).map((p) => ({ ...p, enabled: false }));
  return [...loaded, ...excluded];
}

export function antigravityInstalledPlugins(): AntigravityPlugin[] {
  return pluginsIn(pluginDirs(join(antigravityHome(), 'config', 'plugins')), registeredDirs('plugins.json', MANIFESTS));
}

export function antigravityRepoPlugins(projectDir: string): AntigravityPlugin[] {
  const dir = join(projectDir, '.agents', 'plugins');
  const own = subdirsOf(dir).map((name) => join(dir, name));
  const repository = resolveReal(repositoryRoot(projectDir));
  return pluginsIn(own, repoRegisteredDirs(projectDir, 'plugins.json', MANIFESTS)).map((p) => ({ ...p, repository }));
}

// agy loads no skill or subagent of a disabled plugin, and neither row can say it is off.
export function antigravityEnabledPlugins(): AntigravityPlugin[] {
  return antigravityInstalledPlugins().filter((p) => p.enabled);
}

export function antigravityEnabledRepoPlugins(projectDir: string): AntigravityPlugin[] {
  return antigravityRepoPlugins(projectDir).filter((p) => p.enabled);
}

function skillDirsOf({ root, manifest, repository }: AntigravityPlugin): string[] {
  const declared = manifestPaths(root, manifest.skills).filter(
    (dir) => repository === undefined || contains(repository, resolveReal(dir)),
  );
  return distinctPaths([join(root, 'skills'), ...declared]);
}

function skillsIn(dir: string, plugin: SkillPlugin): SkillEntry[] {
  const base = { origin: 'plugin' as const, plugin, namePrefix: `${plugin.name}:` };
  const single = readSkillFile(join(dir, SKILL_FILE), basename(dir), base);
  return single ? [single] : readSkillDirs([{ ...base, dir }]);
}

export function antigravityPluginSkills(
  installed: AntigravityPlugin,
  accepts: (dir: string) => boolean = () => true,
): SkillEntry[] {
  const entries = skillDirsOf(installed)
    .filter(accepts)
    .flatMap((dir) => skillsIn(dir, installed.plugin));
  return [...new Map(entries.map((e) => [e.path, e])).values()];
}

// Good for one scan: a folder that many plugins link to is read once.
function skillCounter(): (installed: AntigravityPlugin) => number {
  const found = new Map<string, string[]>();
  const pathsIn = (dir: string, plugin: SkillPlugin): string[] => {
    const real = resolveReal(dir);
    const known = found.get(real) ?? skillsIn(dir, plugin).map((s) => relative(dir, s.path));
    found.set(real, known);
    return known.map((path) => join(dir, path));
  };
  return (installed) => new Set(skillDirsOf(installed).flatMap((dir) => pathsIn(dir, installed.plugin))).size;
}

export function antigravityPluginConfig(installed: AntigravityPlugin): { mcpServers: McpServerEntry[]; hooks: HookEntry[] } {
  const { root, plugin, manifest, enabled } = installed;
  const off = enabled ? {} : { enabled: false };
  const portable = str(manifest.$schema).startsWith(AGENT_PLUGINS_SCHEMA);
  const src = { scope: 'plugin' as const, plugin };

  const mcpPath = join(root, portable ? 'mcp.json' : 'mcp_config.json');
  const mcpServers = isReadableRepoConfig(mcpPath) ? readMcpJsonFile(mcpPath, src) : [];
  const hooksPath = join(root, 'hooks.json');
  const parseHooks = portable ? agentPluginHooks : antigravityHooks;
  const hooks = parseHooks(readRepoConfig(hooksPath), { ...src, sourcePath: hooksPath });

  return {
    mcpServers: mcpServers.map((s) => ({ ...s, ...off })),
    hooks: hooks.map((h) => ({ ...h, ...off })),
  };
}

export function antigravityPluginRows(plugins: AntigravityPlugin[]): PluginEntry[] {
  const countSkills = skillCounter();
  return plugins.map((installed) => {
    const { root, plugin, manifest, enabled } = installed;
    const { mcpServers, hooks } = antigravityPluginConfig(installed);
    const description = str(manifest.description);
    return {
      name: plugin.name,
      ...(plugin.version ? { version: plugin.version } : {}),
      ...(description ? { description } : {}),
      kind: 'bundle',
      ...(enabled ? {} : { enabled: false }),
      contents: { skills: countSkills(installed), mcpServers: mcpServers.length, hooks: hooks.length },
      sourcePath: root,
    };
  });
}
