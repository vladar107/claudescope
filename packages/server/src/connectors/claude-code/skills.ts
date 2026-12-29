import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { claudeHome, claudePluginsDir } from '../../settings.js';
import { readPluginSkills } from '../plugin-skills.js';
import { readSkillDirs } from '../skill-md.js';
import type { SkillEntry } from '../types.js';

interface PluginInstall {
  scope?: string;
  installPath?: string;
  projectPath?: string;
  version?: string;
}

interface InstalledPluginsManifest {
  version?: number;
  plugins?: Record<string, PluginInstall[]>;
}

export function readInstalledPlugins(): Record<string, PluginInstall[]> {
  const manifestPath = join(claudePluginsDir(), 'installed_plugins.json');
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as InstalledPluginsManifest | null;
    const plugins = manifest?.plugins ?? {};
    return typeof plugins === 'object' && plugins !== null ? plugins : {};
  } catch {
    return {};
  }
}

const OWNER_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

// Marketplace name to its GitHub `owner/repo`. Only that field is read.
export function marketplaceRepos(pluginsDir = claudePluginsDir()): Map<string, string> {
  const repos = new Map<string, string>();
  try {
    const known = JSON.parse(readFileSync(join(pluginsDir, 'known_marketplaces.json'), 'utf8')) as Record<
      string,
      { source?: { source?: unknown; repo?: unknown } } | null
    > | null;
    for (const [name, entry] of Object.entries(known ?? {})) {
      const source = entry?.source;
      if (source?.source === 'github' && typeof source.repo === 'string' && OWNER_REPO.test(source.repo)) {
        repos.set(name, source.repo);
      }
    }
  } catch {
    /* no marketplaces file: plugin skills carry no repository */
  }
  return repos;
}

function pluginSkills(): SkillEntry[] {
  const plugins = readInstalledPlugins();
  const repos = marketplaceRepos();
  const out: SkillEntry[] = [];
  for (const [key, installs] of Object.entries(plugins)) {
    const [name, marketplace] = key.split('@');
    if (!name || !Array.isArray(installs)) continue;
    for (const install of installs) {
      if (typeof install?.installPath !== 'string' || !isAbsolute(install.installPath)) continue;
      const plugin: SkillPlugin = {
        name,
        ...(marketplace ? { marketplace } : {}),
        ...(install.version ? { version: install.version } : {}),
        ...(marketplace && repos.has(marketplace) ? { repo: repos.get(marketplace)! } : {}),
      };
      out.push(...readPluginSkills(install.installPath, plugin, `${name}:`));
    }
  }
  return out;
}

export function claudeCodeSkills(): SkillEntry[] {
  return [...readSkillDirs([{ dir: join(claudeHome(), 'skills'), origin: 'user' }]), ...pluginSkills()];
}
