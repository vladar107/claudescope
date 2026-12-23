import { join } from 'node:path';
import { grokHome, sharedSkillsDirBeside } from '../../settings.js';
import { readSkillDirs } from '../skill-md.js';
import type { SkillEntry } from '../types.js';

export function grokSkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(grokHome(), 'skills'), origin: 'user' },
    { dir: sharedSkillsDirBeside(grokHome()), origin: 'shared' },
  ]);
}
