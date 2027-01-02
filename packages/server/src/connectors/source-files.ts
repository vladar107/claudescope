import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, openSync, readdirSync, readSync, statSync, type Dirent } from 'node:fs';
import type { DiscoveredFile, ReportUnreadable } from './types.js';

/** Whether a failed read means that nothing is there. Any other error leaves that in doubt. */
export function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function listDir(dir: string, unreadable?: ReportUnreadable): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (!isAbsent(err)) unreadable?.(dir);
    return [];
  }
}

export function statSource(
  path: string,
  unreadable?: ReportUnreadable,
): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null {
  try {
    // A miss is common for a transcript that can be in several places, and an exception for each is slow.
    const st = statSync(path, { throwIfNoEntry: false });
    return st ? { mtimeMs: Math.floor(st.mtimeMs), size: st.size } : null;
  } catch (err) {
    if (!isAbsent(err)) unreadable?.(path);
    return null;
  }
}

/**
 * For facts that are not in the transcript: added to its size and its time by `discover`, so that the indexer loads it
 * again when one of them changes. Both stay small, because users see the size and the time.
 */
export function changeMark(...facts: string[]): { bytes: number; ms: number } {
  const hash = createHash('sha256').update(JSON.stringify(facts)).digest();
  return { bytes: 1 + (hash.readUInt32BE(0) % 1021), ms: hash.readUInt32BE(4) % 997 };
}

export function isAccessible(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether something is there that cannot be read. */
export function isUnreadable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return false;
  } catch (err) {
    return !isAbsent(err);
  }
}

/** For the files beside a transcript that its rows depend on: a missing one is normal, an unreadable one is not. */
export function assertReadable(...paths: string[]): void {
  for (const path of paths) {
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
    } catch (err) {
      if (!isAbsent(err)) throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
