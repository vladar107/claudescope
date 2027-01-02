import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { packedPath } from './compressed-rollout-fixture.js';
import { sha256 } from './helpers.js';

/** Of a rollout at `<home>/sessions/YYYY/MM/DD/<name>`. */
export const archiveDirOf = (path: string): string =>
  join(dirname(dirname(dirname(dirname(dirname(path))))), 'archived_sessions');

/** Where `codex archive` puts the plain form. */
export const archivedPath = (path: string): string => join(archiveDirOf(path), basename(path));

/** The one file that holds a rollout, in either folder and either form. */
export function storedAt(path: string): string {
  const found = [path, archivedPath(path)].flatMap((p) => [p, packedPath(p)]).filter((p) => existsSync(p));
  if (found.length !== 1) throw new Error(`${path} is in ${found.length} places`);
  return found[0]!;
}

/** As `codex archive` does it: the file is moved as it is. */
export function archiveRollout(path: string): void {
  const from = storedAt(path);
  mkdirSync(archiveDirOf(path), { recursive: true });
  renameSync(from, join(archiveDirOf(path), basename(from)));
}

/** As `codex unarchive` does it: the file gets a new time. */
export function unarchiveRollout(path: string): void {
  const from = storedAt(path);
  const to = join(dirname(path), basename(from));
  mkdirSync(dirname(path), { recursive: true });
  renameSync(from, to);
  const now = new Date();
  utimesSync(to, now, now);
}

/** Every file and folder below a folder. A folder's time tells of a file that was there only for a moment. */
export const treeOf = (dir: string): Record<string, unknown> =>
  Object.fromEntries(
    (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
      const path = join(dir, name);
      const { ino, mode, mtimeNs } = lstatSync(path, { bigint: true });
      return [name, { ino, mode, mtimeNs, content: lstatSync(path).isFile() ? sha256(readFileSync(path)) : null }];
    }),
  );
