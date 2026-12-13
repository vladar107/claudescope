import { join } from 'node:path';
import { antigravityDesktopDir, antigravityHome } from '../../settings.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs } from '../skill-md.js';

export function antigravitySkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(antigravityDesktopDir(), 'skills'), origin: 'user' },
    { dir: join(antigravityHome(), 'config', 'skills'), origin: 'user' },
  ]);
}
