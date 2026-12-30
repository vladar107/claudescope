import { readdirSync, type Dirent } from 'node:fs';
import { join, sep } from 'node:path';
import { MIRROR_DIR, MIRRORS_DIR } from './config.js';

export const DEFAULT_STORAGE = 'default';

const STORAGE_ID_RE = /^[0-9a-f]{8}$/;

export function isStorageId(v: unknown): v is string {
  return typeof v === 'string' && (v === DEFAULT_STORAGE || STORAGE_ID_RE.test(v));
}

export function mirrorDirOf(storageId: string): string {
  if (!isStorageId(storageId)) throw new Error(`Invalid storage id ${JSON.stringify(storageId)}`);
  return storageId === DEFAULT_STORAGE ? MIRROR_DIR : join(MIRRORS_DIR, storageId);
}

/** Every mirror on disk, also of a removed storage whose downloads were kept. Throws if they cannot be listed. */
export function mirrorDirs(): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(MIRRORS_DIR, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    entries = [];
  }
  const ids = entries.filter((e) => e.isDirectory() && STORAGE_ID_RE.test(e.name)).map((e) => e.name);
  return [MIRROR_DIR, ...ids.sort().map(mirrorDirOf)];
}

export interface MirrorPlace {
  machineDir: string;
  machineId: string;
  /** Relative to the machine dir, so equal for the copies of one file in several mirrors. */
  relPath: string;
}

export function mirrorPlace(path: string): MirrorPlace | null {
  let dir = MIRROR_DIR;
  if (path.startsWith(MIRRORS_DIR + sep)) {
    const end = path.indexOf(sep, MIRRORS_DIR.length + 1);
    if (end < 0) return null;
    dir = path.slice(0, end);
  } else if (!path.startsWith(MIRROR_DIR + sep)) {
    return null;
  }
  const end = path.indexOf(sep, dir.length + 1);
  if (end < 0) return null;
  const machineDir = path.slice(0, end);
  return { machineDir, machineId: machineDir.slice(dir.length + 1), relPath: path.slice(end + 1) };
}
