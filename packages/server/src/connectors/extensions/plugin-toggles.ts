import { join } from 'node:path';
import { rec } from '../json.js';
import { isMachineLocal, readRepoConfig } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';
import type { PluginEntry } from '../types.js';

export interface PluginToggle {
  key: string;
  enabled: boolean;
}

export interface ToggleOptions {
  // In override order: a later file wins for the same plugin.
  files: readonly string[];
  read: (config: Record<string, unknown>) => PluginToggle[];
  // The copy installed on this machine, which the repository only names.
  installed: (name: string, marketplace: string | undefined) => PluginEntry | undefined;
  // With the home directory itself indexed as a project, this file is the agent's own config.
  homeConfig?: string;
}

// The key is the only repository-controlled text shown, so anything but a plain plugin id is dropped.
const PLUGIN_KEY = /^([A-Za-z0-9][\w.-]{0,99})(?:@([A-Za-z0-9][\w.-]{0,99}))?$/;

export function enabledPluginsMap(config: Record<string, unknown>): PluginToggle[] {
  return Object.entries(rec(config.enabledPlugins)).flatMap(([key, enabled]) =>
    typeof enabled === 'boolean' ? [{ key, enabled }] : [],
  );
}

// A repository can commit any number of keys, and each one shown costs a look at the installed copy.
const MAX_SWITCHES = 500;

interface PluginSwitch {
  name: string;
  marketplace?: string;
  enabled: boolean;
  path: string;
}

export function pluginSwitches(projectDir: string, opts: Omit<ToggleOptions, 'installed'>): PluginSwitch[] {
  const home = opts.homeConfig ? resolveReal(opts.homeConfig) : undefined;
  const winners = new Map<string, PluginSwitch>();
  for (const rel of opts.files) {
    const path = join(projectDir, rel);
    if (home !== undefined && resolveReal(path) === home) continue;
    for (const { key, enabled } of opts.read(readRepoConfig(path))) {
      const id = PLUGIN_KEY.exec(key);
      if (!id || (!winners.has(key) && winners.size >= MAX_SWITCHES)) continue;
      winners.set(key, { name: id[1]!, ...(id[2] ? { marketplace: id[2] } : {}), enabled, path });
    }
  }
  return [...winners.values()];
}

export function projectPluginToggles(projectDir: string, opts: ToggleOptions): PluginEntry[] {
  return pluginSwitches(projectDir, opts).map(({ name, marketplace, enabled, path }) => {
    const copy = opts.installed(name, marketplace);
    return {
      name,
      ...(marketplace ? { marketplace } : {}),
      ...(copy?.version ? { version: copy.version } : {}),
      ...(copy?.description ? { description: copy.description } : {}),
      kind: 'bundle',
      enabled,
      ...(copy ? {} : { installed: false }),
      ...(copy?.contents ? { contents: copy.contents } : {}),
      ...(isMachineLocal(path) ? { uncommitted: true } : {}),
      sourcePath: path,
    };
  });
}
