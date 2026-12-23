import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { antigravityHome } from '../../settings.js';
import { readJsonFile } from '../extensions/config-files.js';
import { agentPluginHooks, antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import type { PluginBundle } from '../extensions/plugin-bundle.js';
import { rec, str } from '../json.js';
import { manifestPaths } from '../plugin-skills.js';
import { readSkillDirs, readSkillFile, SKILL_FILE } from '../skill-md.js';
import type { SkillEntry } from '../types.js';

const MANIFESTS = ['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'plugin.json'];
const AGENT_PLUGINS_SCHEMA = 'https://agent-plugins.org/';

export interface AntigravityPlugin {
  root: string;
  plugin: SkillPlugin;
  manifest: Record<string, unknown>;
  enabled: boolean;
}

// Unlike `subdirsOf` this keeps linked entries: agy installs some plugins as symbolic links.
function pluginDirNames(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
}

export function antigravityInstalledPlugins(): AntigravityPlugin[] {
  const config = join(antigravityHome(), 'config');
  const states = rec(rec(readJsonFile(join(config, 'config.json'))).plugins);
  const out: AntigravityPlugin[] = [];
  for (const name of pluginDirNames(join(config, 'plugins'))) {
    const root = join(config, 'plugins', name);
    const manifestPath = MANIFESTS.map((m) => join(root, m)).find((p) => existsSync(p));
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

// agy loads no skill or subagent of a disabled plugin, and neither row can say it is off.
export function antigravityEnabledPlugins(): AntigravityPlugin[] {
  return antigravityInstalledPlugins().filter((p) => p.enabled);
}

export function antigravityPluginSkills({ root, plugin, manifest }: AntigravityPlugin): SkillEntry[] {
  const base = { origin: 'plugin' as const, plugin };
  const dirs = [...new Set([join(root, 'skills'), ...manifestPaths(root, manifest.skills)])];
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

  const mcpServers = readMcpJsonFile(join(root, portable ? 'mcp.json' : 'mcp_config.json'), src);
  const hooksPath = join(root, 'hooks.json');
  const parseHooks = portable ? agentPluginHooks : antigravityHooks;
  const hooks = parseHooks(readJsonFile(hooksPath), { ...src, sourcePath: hooksPath });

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
