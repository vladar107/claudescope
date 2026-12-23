import { join } from 'node:path';
import { antigravityDesktopDir, antigravityHome, sharedSkillsDirBeside } from '../../settings.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs } from '../skill-md.js';
import { antigravityEnabledPlugins, antigravityPluginSkills } from './plugins.js';

export function antigravitySkills(): SkillEntry[] {
  const own = readSkillDirs([
    { dir: join(antigravityDesktopDir(), 'skills'), origin: 'user' },
    { dir: join(antigravityHome(), 'config', 'skills'), origin: 'user' },
    { dir: sharedSkillsDirBeside(antigravityHome()), origin: 'shared' },
  ]);
  return [...own, ...antigravityEnabledPlugins().flatMap(antigravityPluginSkills)];
}
