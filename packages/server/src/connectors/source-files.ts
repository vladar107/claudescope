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
    const st = statSync(path);
    return { mtimeMs: Math.floor(st.mtimeMs), size: st.size };
  } catch (err) {
    if (!isAbsent(err)) unreadable?.(path);
    return null;
  }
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
