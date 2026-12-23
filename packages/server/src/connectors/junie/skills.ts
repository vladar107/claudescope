import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { junieHome, sharedSkillsDirBeside } from '../../settings.js';
import { readSkillDirs, type SkillDirSpec } from '../skill-md.js';
import type { SkillEntry } from '../types.js';

function compareBuilds(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function bundledSkillsDir(): SkillDirSpec[] {
  const versionsDir = join(junieHome(), 'versions');
  let builds: string[];
  try {
    builds = readdirSync(versionsDir).filter((name) => /^\d+(\.\d+)*$/.test(name));
  } catch {
    return [];
  }
  const newest = builds.sort(compareBuilds).at(-1);
  return newest ? [{ dir: join(versionsDir, newest, 'skills'), origin: 'system' }] : [];
}

export function junieSkills(): SkillEntry[] {
  return readSkillDirs([
    { dir: join(junieHome(), 'skills'), origin: 'user' },
    { dir: sharedSkillsDirBeside(junieHome()), origin: 'shared' },
    ...bundledSkillsDir(),
  ]);
}
