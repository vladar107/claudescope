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

function pluginSkills(): SkillEntry[] {
  const plugins = readInstalledPlugins();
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
      };
      out.push(...readPluginSkills(install.installPath, plugin, `${name}:`));
    }
  }
  return out;
}

export function claudeCodeSkills(): SkillEntry[] {
  return [...readSkillDirs([{ dir: join(claudeHome(), 'skills'), origin: 'user' }]), ...pluginSkills()];
}
