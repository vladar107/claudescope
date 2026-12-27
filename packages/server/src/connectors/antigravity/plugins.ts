import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { antigravityHome } from '../../settings.js';
import { isReadableRepoConfig, readJsonFile, subdirsOf } from '../extensions/config-files.js';
import { agentPluginHooks, antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import type { PluginBundle } from '../extensions/plugin-bundle.js';
import { rec, str } from '../json.js';
import { distinctPaths, manifestPaths } from '../plugin-skills.js';
import { contains, readRepoConfig } from '../project-extensions.js';
import { readSkillDirs, readSkillFile, resolveReal, SKILL_FILE } from '../skill-md.js';
import type { SkillEntry } from '../types.js';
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

// Many small plugins of a repository can link to one large folder: it is read for the first of them.
export function firstToRead(): (dir: string) => boolean {
  const read = new Set<string>();
  return (dir) => {
    const real = resolveReal(dir);
    return !read.has(real) && !!read.add(real);
  };
}

export function antigravityPluginSkills(
  { root, plugin, manifest, repository }: AntigravityPlugin,
  accepts: (dir: string) => boolean = () => true,
): SkillEntry[] {
  const base = { origin: 'plugin' as const, plugin, namePrefix: `${plugin.name}:` };
  const declared = manifestPaths(root, manifest.skills).filter(
    (dir) => repository === undefined || contains(repository, resolveReal(dir)),
  );
  const dirs = distinctPaths([join(root, 'skills'), ...declared]).filter(accepts);
  const entries = dirs.flatMap((dir) => {
    const single = readSkillFile(join(dir, SKILL_FILE), basename(dir), base);
    return single ? [single] : readSkillDirs([{ ...base, dir }]);
  });
  return [...new Map(entries.map((e) => [e.path, e])).values()];
}

export function antigravityBundle(installed: AntigravityPlugin): PluginBundle {
  const { root, plugin, manifest, enabled } = installed;
  const off = enabled ? {} : { enabled: false };
  const portable = str(manifest.$schema).startsWith(AGENT_PLUGINS_SCHEMA);
  const src = { scope: 'plugin' as const, plugin };

  const mcpPath = join(root, portable ? 'mcp.json' : 'mcp_config.json');
  const mcpServers = isReadableRepoConfig(mcpPath) ? readMcpJsonFile(mcpPath, src) : [];
  const hooksPath = join(root, 'hooks.json');
  const parseHooks = portable ? agentPluginHooks : antigravityHooks;
  const hooks = parseHooks(readRepoConfig(hooksPath), { ...src, sourcePath: hooksPath });

  const description = str(manifest.description);
  return {
    plugin: {
      name: plugin.name,
      ...(plugin.version ? { version: plugin.version } : {}),
      ...(description ? { description } : {}),
      kind: 'bundle',
      ...off,
      contents: {
        skills: antigravityPluginSkills(installed).length,
        mcpServers: mcpServers.length,
        hooks: hooks.length,
      },
      sourcePath: root,
    },
    mcpServers: mcpServers.map((s) => ({ ...s, ...off })),
    hooks: hooks.map((h) => ({ ...h, ...off })),
  };
}
