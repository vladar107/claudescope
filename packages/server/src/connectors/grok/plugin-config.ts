import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { expandHome } from '../../config.js';
import { grokHome } from '../../settings.js';
import { linkedSubdirsOf, readJsonFile, readTomlFile } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { marketplaceRepos } from '../claude-code/skills.js';

export interface PluginLists {
  enabled: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
}

export interface HomePluginConfig extends PluginLists {
  paths: string[];
}

export interface ClaudeInstall {
  root: string;
  plugin: SkillPlugin;
  projectOnly: boolean;
}

const SYSTEM_DIR = '/etc/grok';

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string');

export const grokConfigPath = (): string => join(grokHome(), 'config.toml');

export function listsIn(plugins: Record<string, unknown>): PluginLists {
  return { enabled: new Set(strings(plugins.enabled)), disabled: new Set(strings(plugins.disabled)) };
}

export function pluginPathsIn(plugins: Record<string, unknown>): string[] {
  return strings(plugins.paths).map((path) => expandHome(path.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, '~')));
}

// From lowest to highest. A list in a later file replaces the same list of an earlier one.
export function homePluginConfig(): HomePluginConfig {
  const files = [
    join(SYSTEM_DIR, 'managed_config.toml'),
    join(grokHome(), 'managed_config.toml'),
    grokConfigPath(),
    join(grokHome(), 'requirements.toml'),
    join(SYSTEM_DIR, 'requirements.toml'),
  ];
  const plugins = Object.assign({}, ...files.map((file) => rec(rec(readTomlFile(file)).plugins))) as Record<string, unknown>;
  const paths = pluginPathsIn(plugins).filter((path) => isAbsolute(path));
  return { ...listsIn(plugins), paths: paths.map((path) => resolve(path)) };
}

// Grok looks beside its own home, not in CLAUDE_CONFIG_DIR.
const claudeDir = (): string => join(dirname(grokHome()), '.claude');

const claudeFile = (...path: string[]): Record<string, unknown> => rec(readJsonFile(join(claudeDir(), ...path)));

const KEY_PART = /^[A-Za-z0-9][\w.-]{0,99}$/;

function parseKey(key: string): { name: string; marketplace?: string } | undefined {
  const [name = '', marketplace] = key.split('@');
  if (!KEY_PART.test(name) || (marketplace !== undefined && !KEY_PART.test(marketplace))) return undefined;
  return { name, ...(marketplace ? { marketplace } : {}) };
}

// By plugin name: a `false` under any marketplace wins.
export function claudeSwitches(): ReadonlyMap<string, boolean> {
  const switches = new Map<string, boolean>();
  // Once Claude Code's settings are imported, Grok stops reading its switches.
  if (rec(rec(readTomlFile(grokConfigPath())).claude_compat).imported === true) return switches;
  for (const [key, on] of Object.entries(rec(claudeFile('settings.json').enabledPlugins))) {
    const name = parseKey(key)?.name;
    if (name !== undefined && typeof on === 'boolean') switches.set(name, on && switches.get(name) !== false);
  }
  return switches;
}

// Without this, Claude Code's plugins alone would make Grok look installed.
const readsClaude = (): boolean => existsSync(grokHome());

export function claudePluginDirs(): string[] {
  if (!readsClaude()) return [];
  const plugins = join(claudeDir(), 'plugins');
  const known = claudeFile('plugins', 'known_marketplaces.json');
  const fromMarketplaces = Object.keys(rec(claudeFile('settings.json').enabledPlugins)).flatMap((key) => {
    const { name, marketplace } = parseKey(key) ?? {};
    const location = marketplace ? str(rec(known[marketplace]).installLocation) : '';
    return name && isAbsolute(location) ? ['plugins', 'external_plugins'].map((dir) => join(location, dir, name)) : [];
  });
  return [...pluginDirsIn(plugins), ...fromMarketplaces];
}

export function claudeInstalls(): ClaudeInstall[] {
  if (!readsClaude()) return [];
  const repos = marketplaceRepos(join(claudeDir(), 'plugins'));
  return Object.entries(rec(claudeFile('plugins', 'installed_plugins.json').plugins)).flatMap(([key, value]) => {
    const id = parseKey(key);
    const installs = (Array.isArray(value) ? value : []).map(rec).filter((i) => isAbsolute(str(i.installPath)));
    const install = installs.find((i) => i.projectPath === undefined) ?? installs[0];
    if (!id || !install) return [];
    const version = str(install.version);
    const repo = id.marketplace && repos.get(id.marketplace);
    return [
      {
        root: str(install.installPath),
        plugin: { ...id, ...(version ? { version } : {}), ...(repo ? { repo } : {}) },
        projectOnly: install.projectPath !== undefined,
      },
    ];
  });
}

export function pluginDirsIn(dir: string): string[] {
  return linkedSubdirsOf(dir)
    .filter((name) => name !== 'marketplaces')
    .map((name) => join(dir, name));
}
