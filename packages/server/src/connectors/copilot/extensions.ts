import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { copilotHome } from '../../settings.js';
import { rec } from '../json.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile, subdirsOf } from '../extensions/config-files.js';
import { claudeStyleHooks, copilotHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import { readPluginBundle, type PluginBundle } from '../extensions/plugin-bundle.js';
import { enabledPluginsMap, projectPluginToggles } from '../extensions/plugin-toggles.js';
import { projectHookDir, projectHooksIn } from '../project-extensions.js';

const DIRECT = '_direct';

function bundles(): PluginBundle[] {
  const base = join(copilotHome(), 'installed-plugins');
  const out: PluginBundle[] = [];
  for (const group of subdirsOf(base)) {
    for (const name of subdirsOf(join(base, group))) {
      out.push(
        readPluginBundle(join(base, group, name), group === DIRECT ? { name } : { name, marketplace: group }),
      );
    }
  }
  return out;
}

export function copilotMcpServers(): McpServerEntry[] {
  const user = readMcpJsonFile(join(copilotHome(), 'mcp-config.json'), { scope: 'user' });
  return [...user, ...bundles().flatMap((b) => b.mcpServers)];
}

export function copilotHookEntries(): HookEntry[] {
  const home = copilotHome();
  const out: HookEntry[] = [];
  for (const file of filesIn(join(home, 'hooks'), '.json')) {
    out.push(...copilotHooks(readJsonFile(file), { scope: 'user', sourcePath: file }));
  }
  const settingsPath = join(home, 'settings.json');
  const inline = rec(readJsonFile(settingsPath)).hooks;
  if (inline !== undefined) out.push(...copilotHooks({ hooks: inline }, { scope: 'user', sourcePath: settingsPath }));
  return [...out, ...bundles().flatMap((b) => b.hooks)];
}

export function copilotPlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

// Copilot also reads Claude Code's repository settings for hooks and enabledPlugins.
const CLAUDE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'];
const REPO_SETTINGS = ['.github/copilot/settings.json', '.github/copilot/settings.local.json'];

const nativeHooks: typeof claudeStyleHooks = (hooks, src) => copilotHooks({ hooks }, src);

export function copilotProjectHooks(projectDir: string): HookEntry[] {
  return [
    ...projectHookDir(projectDir, '.github/hooks', nativeHooks),
    ...projectHooksIn(projectDir, REPO_SETTINGS, nativeHooks),
    ...projectHooksIn(projectDir, CLAUDE_SETTINGS),
  ];
}

export function copilotProjectPlugins(projectDir: string): PluginEntry[] {
  return projectPluginToggles(projectDir, {
    files: [...CLAUDE_SETTINGS, ...REPO_SETTINGS],
    read: enabledPluginsMap,
    installed: (name, marketplace) => {
      const root = join(copilotHome(), 'installed-plugins', marketplace ?? DIRECT, name);
      if (!existsSync(root)) return undefined;
      return readPluginBundle(root, { name, ...(marketplace ? { marketplace } : {}) }).plugin;
    },
  });
}
