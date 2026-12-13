import { dirname, join } from 'node:path';
import { piHome, sharedSkillsDirBeside } from '../../settings.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs } from '../skill-md.js';

export function piSkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(piHome(), 'skills'), origin: 'user', recursive: true, rootFiles: true },
    { dir: sharedSkillsDirBeside(dirname(piHome())), origin: 'shared', recursive: true },
  ]);
}
