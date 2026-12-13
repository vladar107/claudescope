import { join } from 'node:path';
import { claudeHome, opencodeConfigDir, sharedSkillsDirBeside } from '../../settings.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs } from '../skill-md.js';

export function opencodeSkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(opencodeConfigDir(), 'skills'), origin: 'user' },
    { dir: join(opencodeConfigDir(), 'skill'), origin: 'user' },
    { dir: join(claudeHome(), 'skills'), origin: 'shared' },
    { dir: sharedSkillsDirBeside(claudeHome()), origin: 'shared' },
  ]);
}
