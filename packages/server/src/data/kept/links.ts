import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { KeptLinkFailure } from '@claudescope/shared';
import { STATE_DIR_MODE, STATE_FILE_MODE } from '../../config.js';
import { isAbsent } from '../../connectors/source-files.js';
import { segmentsUnder } from '../../connectors/sync-files.js';
import type { AgentConnector, SourceRoot, SyncFiles } from '../../connectors/types.js';
import { keptRootPath } from '../../kept-paths.js';
import { retryDelayMs } from '../../util/retry-delay.js';

// While the original exists, a link is the same file as the agent's. Nothing here may open one for writing or change
// its mode or times. Only the files with records of several sessions are our own.

export type SyncedConnector = AgentConnector & { sync: SyncFiles };

export const isSynced = (connector: AgentConnector): connector is SyncedConnector => connector.sync !== undefined;

export const keptRootOf = (connector: AgentConnector, root: SourceRoot): SourceRoot => ({
  name: root.name,
  path: keptRootPath(connector.id, root.name),
});

/** The path of the same file below another root. */
export function movedPath(from: SourceRoot, to: SourceRoot, path: string): string | null {
  const segments = segmentsUnder(from.path, path);
  return segments && join(to.path, ...segments);
}

export function rootOf(roots: readonly SourceRoot[], path: string): SourceRoot | null {
  let best: SourceRoot | null = null;
  for (const root of roots) {
    if (segmentsUnder(root.path, path) && (!best || root.path.length > best.path.length)) best = root;
  }
  return best;
}

/** The file that holds a transcript. An agent can move or compress one, which keeps its path in the index. */
export const storedPath = (connector: AgentConnector, path: string): string => connector.storedPath?.(path) ?? path;

const linked = new Set<string>();
const failures = new Map<string, { connectorId: string; reason: string; attempts: number; retryAtMs: number }>();
// Roots whose file system cannot link into the state directory. One file tells it for all of them.
const stoppedRoots = new Map<string, { connectorId: string; reason: string; retryAtMs: number }>();
const STOP_MS = 3_600_000;
const UNSUPPORTED = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const rootKey = (connector: AgentConnector, root: SourceRoot): string => `${connector.id}\0${root.path}`;

/** Links `source` beside `target`, or returns false if `target` is that file already. */
function stageLink(source: string, target: string): boolean {
  const real = realpathSync(source);
  const from = statSync(real, { bigint: true });
  const known = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (known && known.ino === from.ino && known.dev === from.dev) return false;
  mkdirSync(dirname(target), { recursive: true, mode: STATE_DIR_MODE });
  rmSync(`${target}.next`, { force: true });
  linkSync(real, `${target}.next`);
  return true;
}

function linkFile(source: string, target: string): void {
  if (stageLink(source, target)) renameSync(`${target}.next`, target);
}

function readOwn(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if (isAbsent(err)) return '';
    throw err;
  }
}

function writeOwn(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: STATE_DIR_MODE });
  const next = `${path}.next`;
  rmSync(next, { force: true });
  writeFileSync(next, content, { mode: STATE_FILE_MODE, flag: 'wx' });
  renameSync(next, path);
}

const linesOf = (content: string): string[] => content.split('\n').filter((line) => line !== '');

function keepRecords(connector: SyncedConnector, root: SourceRoot, to: SourceRoot, path: string, link: string): void {
  const { sync } = connector;
  for (const shared of sync.sharedFiles(root)) {
    const target = movedPath(root, to, shared);
    if (!target) continue;
    const made = sync.madeShared?.(shared, root);
    const content = made ? made.text() : readFileSync(shared, 'utf8');
    const current = linesOf(sync.filterShared(shared, content, [path], root));
    if (current.length === 0) continue;
    const stored = readOwn(target);
    const before = new Set(linesOf(sync.filterShared(target, stored, [link], to)));
    if (before.size === current.length && current.every((line) => before.has(line))) continue;
    // A record can be a newer version of one that is stored, and readers take the first.
    const others = linesOf(stored).filter((line) => !before.has(line));
    writeOwn(target, `${[...others, ...current].join('\n')}\n`);
  }
}

/**
 * Never throws: a file that cannot be linked is still indexed. `isRead` tells that its content was just read in full:
 * a compressed file can be damaged, and replaces the link of the plain one only then.
 */
export function linkTranscript(connector: SyncedConnector, roots: readonly SourceRoot[], path: string, isRead: boolean): void {
  const root = rootOf(roots, path);
  if (!root) return;
  const key = rootKey(connector, root);
  if (Date.now() < (stoppedRoots.get(key)?.retryAtMs ?? 0)) return;
  const to = keptRootOf(connector, root);
  const link = movedPath(root, to, path)!;
  let source = path;
  let target = link;
  let staged = false;
  try {
    source = storedPath(connector, path);
    target = join(dirname(link), basename(source));
    const before = storedPath(connector, link);
    if (!isRead && target !== link && before !== target && existsSync(before)) {
      linked.add(path);
      return;
    }
    // The transcript gets its name last, so that one that is linked has what it needs. It is linked first, because
    // nothing may be written for one that cannot be.
    staged = stageLink(source, target);
    keepRecords(connector, root, to, path, link);
    for (const file of connector.sync.companions(path, root)) {
      const companion = movedPath(root, to, file);
      if (companion) linkFile(file, companion);
    }
    if (staged) renameSync(`${target}.next`, target);
    if (before !== target) rmSync(before, { force: true });
    linked.add(path);
    failures.delete(path);
    stoppedRoots.delete(key);
  } catch (err) {
    linked.delete(path);
    const isGone = !existsSync(source);
    if (staged) {
      try {
        // It can be the last name of the file.
        if (isGone) renameSync(`${target}.next`, target);
        else rmSync(`${target}.next`, { force: true });
      } catch {}
    }
    if (isGone) return;
    const reason = (err as NodeJS.ErrnoException).code ?? 'unknown';
    if (UNSUPPORTED.has(reason)) {
      stoppedRoots.set(key, { connectorId: connector.id, reason, retryAtMs: Date.now() + STOP_MS });
      return;
    }
    const attempts = (failures.get(path)?.attempts ?? 0) + 1;
    failures.set(path, { connectorId: connector.id, reason, attempts, retryAtMs: Date.now() + retryDelayMs(attempts) });
  }
}

/** Whether the link of a transcript was not checked yet in this process, and can be now. */
export function needsLink(connector: AgentConnector, roots: readonly SourceRoot[], path: string): boolean {
  if (linked.has(path) || Date.now() < (failures.get(path)?.retryAtMs ?? 0)) return false;
  const root = rootOf(roots, path);
  return root !== null && Date.now() >= (stoppedRoots.get(rootKey(connector, root))?.retryAtMs ?? 0);
}

export function forgetLinks(): void {
  linked.clear();
  failures.clear();
  stoppedRoots.clear();
}

export function forgetMissingFailures(exists: (path: string) => boolean): void {
  for (const path of failures.keys()) if (!exists(path)) failures.delete(path);
}

export function linkFailures(): KeptLinkFailure[] {
  const out = new Map<string, KeptLinkFailure>();
  for (const { connectorId, reason } of failures.values()) {
    const key = `${connectorId}\0${reason}`;
    const entry = out.get(key) ?? { connectorId, reason, files: 0 };
    entry.files = (entry.files ?? 0) + 1;
    out.set(key, entry);
  }
  for (const { connectorId, reason } of stoppedRoots.values()) out.set(`${connectorId}\0${reason}\0`, { connectorId, reason });
  return [...out.values()];
}

function removeEmptyDirs(from: string, root: string): void {
  for (let dir = from; segmentsUnder(root, dir); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/** Removes the links of one transcript below `root`, which is a kept root, and its records. */
export function removeKept(connector: SyncedConnector, root: SourceRoot, path: string, original: string): void {
  const { sync } = connector;
  for (const file of [...sync.companions(path, root), storedPath(connector, path), path]) {
    rmSync(file, { force: true });
    removeEmptyDirs(dirname(file), root.path);
  }
  for (const shared of sync.sharedPaths(root)) {
    const content = readOwn(shared);
    const gone = new Set(linesOf(sync.filterShared(shared, content, [path], root)));
    if (gone.size === 0) continue;
    const rest = linesOf(content).filter((line) => !gone.has(line));
    if (rest.length > 0) writeOwn(shared, `${rest.join('\n')}\n`);
    else rmSync(shared, { force: true });
  }
  linked.delete(original);
}
