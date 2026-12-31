import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { sqlString } from '../../db/duckdb.js';
import { claudeHome } from '../../settings.js';
import { rec } from '../json.js';
import { readJsonFile } from '../extensions/config-files.js';
import { readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { readPluginBundle, type PluginBundle } from '../extensions/plugin-bundle.js';
import { enabledPluginsMap, projectPluginToggles } from '../extensions/plugin-toggles.js';
import { projectHooksIn } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { readInstalledPlugins } from './skills.js';

export function claudeJsonPath(): string {
  const inside = join(claudeHome(), '.claude.json');
  return existsSync(inside) ? inside : join(dirname(claudeHome()), '.claude.json');
}

function settingsPath(): string {
  return join(claudeHome(), 'settings.json');
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function bundles(): PluginBundle[] {
  const enabledPlugins = rec(rec(readJsonFile(settingsPath())).enabledPlugins);
  const out: PluginBundle[] = [];
  const seen = new Set<string>();
  for (const [key, installs] of Object.entries(readInstalledPlugins())) {
    const [name, marketplace] = key.split('@');
    if (!name || !Array.isArray(installs)) continue;
    for (const install of installs) {
      if (typeof install?.installPath !== 'string' || !isAbsolute(install.installPath)) continue;
      const real = realpathOrSelf(install.installPath);
      if (seen.has(real)) continue;
      seen.add(real);
      const plugin: SkillPlugin = {
        name,
        ...(marketplace ? { marketplace } : {}),
        ...(install.version ? { version: install.version } : {}),
      };
      const bundle = readPluginBundle(install.installPath, plugin, enabledPlugins[key] === false ? false : undefined);
      const projectOnly = installs.every((i) => typeof i?.projectPath === 'string');
      out.push(projectOnly ? { ...bundle, plugin: { ...bundle.plugin, scope: 'project' } } : bundle);
    }
  }
  return out;
}

export function claudeCodeMcpServers(): McpServerEntry[] {
  const path = claudeJsonPath();
  const file = rec(readJsonFile(path));
  const out = mcpServersFrom(file.mcpServers, { scope: 'user', sourcePath: path });
  for (const [project, cfg] of Object.entries(rec(file.projects))) {
    out.push(...mcpServersFrom(rec(cfg).mcpServers, { scope: 'project', sourcePath: path, project }));
  }
  return [...out, ...bundles().flatMap((b) => b.mcpServers)];
}

export function claudeCodeHooks(): HookEntry[] {
  return [...readClaudeStyleHooksFile(settingsPath(), { scope: 'user' }), ...bundles().flatMap((b) => b.hooks)];
}

export function claudeCodePlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

const PROJECT_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'];

export function claudeCodeProjectHooks(projectDir: string): HookEntry[] {
  return projectHooksIn(projectDir, PROJECT_SETTINGS);
}

// An install made for another project does not load in this one.
function installedFor(
  installed: ReturnType<typeof readInstalledPlugins>,
  projectDir: string,
  name: string,
  marketplace: string | undefined,
): PluginEntry | undefined {
  const installs = installed[marketplace ? `${name}@${marketplace}` : name];
  if (!Array.isArray(installs)) return undefined;
  const usable = installs.filter((i) => typeof i?.installPath === 'string' && isAbsolute(i.installPath));
  const here = resolveReal(projectDir);
  const install =
    usable.find((i) => typeof i.projectPath === 'string' && resolveReal(i.projectPath) === here) ??
    usable.find((i) => i.projectPath === undefined);
  if (!install) return undefined;
  return readPluginBundle(install.installPath!, {
    name,
    ...(marketplace ? { marketplace } : {}),
    ...(install.version ? { version: install.version } : {}),
  }).plugin;
}

export function claudeCodeProjectPlugins(projectDir: string): PluginEntry[] {
  const all = readInstalledPlugins();
  return projectPluginToggles(projectDir, {
    files: PROJECT_SETTINGS,
    read: enabledPluginsMap,
    installed: (name, marketplace) => installedFor(all, projectDir, name, marketplace),
    homeConfig: settingsPath(),
  });
}

const mcpSegment = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function claudeCodeMcpToolPrefix(server: McpServerEntry): string {
  return server.plugin
    ? `mcp__plugin_${mcpSegment(server.plugin.name)}_${mcpSegment(server.name)}__`
    : `mcp__${mcpSegment(server.name)}__`;
}

export function claudeCodeRefusalKindSql(textExpr: string): string {
  const t = `ltrim(${textExpr})`;
  return `CASE
    WHEN starts_with(${t}, 'The user doesn''t want to') THEN 'user'
    WHEN starts_with(${t}, 'Permission to use ') AND contains(${t}, ' has been denied') THEN 'permission rule'
    WHEN starts_with(${t}, 'Permission for this command was denied by a built-in Claude Code safety') THEN 'safety check'
    WHEN starts_with(${t}, 'Permission for this action was denied by the Claude Code auto mode classifier')
      THEN 'auto mode classifier' || COALESCE(': ' || NULLIF(regexp_extract(${t}, 'Reason: \\[([^\\]]+)\\]', 1), ''), '')
  END`;
}

const INJECTED_PREFIXES = [
  'Base directory for this skill:',
  'Another Claude session sent a message:',
  'Stop hook feedback:',
  'This session is being continued from a previous conversation',
  'Caveat: The messages below',
  '[Image: source:',
  '[Image: original ',
  '[Usage limit reached;',
  '[Earlier usage-limit notes',
  'Your response above was stopped by',
  '# Claude in Chrome browser automation',
];

export function claudeCodeInjectedTurnSql(textExpr: string, parentTextExpr: string): string {
  const prefixes = INJECTED_PREFIXES.map((p) => `starts_with(ltrim(${textExpr}), ${sqlString(p)})`);
  // The body of a slash command can open with any words, but its parent row names the command.
  return `(${[`starts_with(ltrim(${parentTextExpr}), '<command-message>')`, ...prefixes].join(' OR ')})`;
}
