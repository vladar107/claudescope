import { homedir } from 'node:os';
import { join } from 'node:path';
import { isReadableRepoConfig, readJsonFile } from '../../../connectors/extensions/config-files.js';
import { resolveReal } from '../../../connectors/skill-md.js';

/** A skill the `skills` CLI installed, as its lock file records it. */
export interface LockedSkill {
  dir: string;
  source: string;
  sourceType: string;
  slug: string;
}

const MAX_NAME = 255;

const MAX_ENTRIES = 2000;

// The CLI's folder name for a skill (`sanitizeName` in vercel-labs/skills).
export function skillFolderName(name: string): string {
  // A lock file in a repository is untrusted: no regex with a quantifier runs over an unbounded key.
  if (name.length > MAX_NAME) return '';
  const folder = name.toLowerCase().normalize('NFC').replace(/[^a-z0-9._]+/g, '-');
  const edge = (c: string | undefined): boolean => c === '.' || c === '-';
  let start = 0;
  let end = folder.length;
  while (start < end && edge(folder[start])) start++;
  while (end > start && edge(folder[end - 1])) end--;
  return folder.slice(start, end);
}

function readLock(lockPath: string, skillsRoot: string): LockedSkill[] {
  const parsed = readJsonFile(lockPath) as { skills?: unknown } | null | undefined;
  const skills = parsed?.skills;
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) return [];
  const out: LockedSkill[] = [];
  for (const [name, raw] of Object.entries(skills as Record<string, unknown>).slice(0, MAX_ENTRIES)) {
    const entry = raw as { source?: unknown; sourceType?: unknown; skillName?: unknown } | null;
    if (typeof entry?.source !== 'string' || typeof entry.sourceType !== 'string') continue;
    const folder = skillFolderName(name);
    // A renamed skill is audited under the name its source gave it.
    const slug = skillFolderName(typeof entry.skillName === 'string' ? entry.skillName : name);
    if (!folder || !slug) continue;
    out.push({
      dir: resolveReal(join(skillsRoot, folder)),
      source: entry.source,
      sourceType: entry.sourceType,
      slug,
    });
  }
  return out;
}

export function globalSkillLock(): LockedSkill[] {
  const state = process.env.XDG_STATE_HOME;
  const lockPath = state ? join(state, 'skills', '.skill-lock.json') : join(homedir(), '.agents', '.skill-lock.json');
  return readLock(lockPath, join(homedir(), '.agents', 'skills'));
}

export function projectSkillLock(projectDir: string): LockedSkill[] {
  const lockPath = join(projectDir, 'skills-lock.json');
  return isReadableRepoConfig(lockPath) ? readLock(lockPath, join(projectDir, '.agents', 'skills')) : [];
}
