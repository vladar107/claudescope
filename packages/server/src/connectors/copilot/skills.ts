import { join } from 'node:path';
import { copilotHome, sharedSkillsDirBeside } from '../../settings.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs } from '../skill-md.js';

export function copilotSkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(copilotHome(), 'skills'), origin: 'user' },
    { dir: sharedSkillsDirBeside(copilotHome()), origin: 'shared' },
  ]);
}
