import { lstatSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { KEPT_DIR } from '../../config.js';
import { ndjsonCache } from '../../connectors/ndjson-cache.js';
import { connectorById, connectors } from '../../connectors/registry.js';
import { isAbsent } from '../../connectors/source-files.js';
import type { AgentConnector, DiscoveredFile, ReportUnreadable, SourceRoot } from '../../connectors/types.js';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { isKeptPath } from '../../kept-paths.js';
import { keepDeletedSessions, keepMaxAgeDays, keepMaxSizeMb, keepSettingsState, keepingTurnedOff } from '../../settings.js';
import {
  forgetLinks,
  isSynced,
  keptRootOf,
  linkTranscript,
  movedPath,
  removeKept,
  rootOf,
  storedPath,
  type SyncedConnector,
} from './links.js';

// The kept folder holds a link for every transcript, also while the agent still has it. Which of them are read is
// decided here. A session is read either from its originals or from its links as a whole, because connectors find the
// other files of a session only below the same root.

const SWEEP_MS = 3_600_000;
const DAY_MS = 86_400_000;

interface KeptTranscript {
  connector: SyncedConnector;
  root: SourceRoot;
  file: DiscoveredFile;
  original: string;
}

/** The sessions with rows in a file, and whether the file holds a part of their main thread. */
type Sessions = ReadonlyMap<string, boolean>;

interface Candidate extends KeptTranscript {
  /** Whether the agent has deleted the original. */
  gone: boolean;
  /** Null until the file has been loaded. */
  sessions: Sessions | null;
  /** Whether `sessions` comes from the rows in the index, and not from an earlier load. */
  fromIndex: boolean;
}

/** A transcript that holds all that a deleted one does, as it was when they were compared. */
interface CopyOf {
  link: string;
  original: string;
  inode: string;
  size: number;
}

/** What the rows of a kept file told, for a file that is not indexed now. */
interface Known {
  sessions: Sessions;
  copyOf?: CopyOf;
}

export interface KeptSelection {
  /** What to index, by the path of the link. */
  files: ReadonlyMap<string, KeptTranscript>;
  /** Originals that are left out, because the rest of their session is read from the links. */
  replaced: ReadonlySet<string>;
}

interface Selection extends KeptSelection {
  files: Map<string, KeptTranscript>;
  replaced: Set<string>;
  /** Files that the agent has deleted, also those of a session whose main thread it still has. */
  deleted: KeptTranscript[];
  originals: Set<string>;
  inodes: Set<string>;
  sessions: Set<string>;
  unreadable: string[];
  failed: string[];
}

const emptySelection = (): Selection => ({
  files: new Map(),
  replaced: new Set(),
  deleted: [],
  originals: new Set(),
  inodes: new Set(),
  sessions: new Set(),
  unreadable: [],
  failed: [],
});

export interface KeptPass {
  conn: DuckDBConnection;
  /** The transcripts in the source folders of this machine. */
  originals: ReadonlyMap<string, { connector: AgentConnector }>;
  indexed: ReadonlyMap<string, { connectorId: string | null }>;
  /** Whether the source that holds this original could not be read. */
  inDoubt(connector: AgentConnector, path: string): boolean;
  unreadable: ReportUnreadable;
  failed(connectorId: string): void;
}

let selection = emptySelection();
let swept: { conn: DuckDBConnection; key: string; atMs: number } | null = null;
// Something in the next sweep will differ without a change on disk.
let owed = false;
// The last sweep could not read all kept files. The next pass tries again, but none is made for it.
let incomplete = false;
let known = new Map<string, Known>();
const storedKnown = new WeakMap<DuckDBConnection, string>();
let deleteAll = false;
const deletions = new Set<string>();

/** Deletes a kept session, or all of them, in the next pass. */
export function requestKeptDeletion(sessionId: string | null): void {
  if (sessionId === null) deleteAll = true;
  else deletions.add(sessionId);
}

export function resetKeptForTests(): void {
  selection = emptySelection();
  swept = null;
  owed = false;
  incomplete = false;
  known.clear();
  deleteAll = false;
  deletions.clear();
  companionsOf.clear();
  forgetLinks();
}

/** An original of a kept session has appeared, such as one that was restored at another path. */
export function noteLoadedSessions(sessionIds: readonly string[]): void {
  if (sessionIds.some((id) => selection.sessions.has(id))) owed = true;
}

/** Whether the next pass has to look at the kept files again, without a change on disk. */
export const isKeptSweepOwed = (): boolean => owed;

type Roots = ReadonlyMap<string, SourceRoot[]>;

export const syncedRoots = (): Roots => new Map(connectors.filter(isSynced).map((c) => [c.id, c.roots()]));

/** The link that stands for an original, or the original of a link. */
export function counterpartOf(connector: AgentConnector, roots: Roots, path: string): string | null {
  const originals = roots.get(connector.id) ?? [];
  const kept = originals.map((root) => keptRootOf(connector, root));
  const [from, to] = isKeptPath(path) ? [kept, originals] : [originals, kept];
  const root = rootOf(from, path);
  return root && movedPath(root, to[from.indexOf(root)]!, path);
}

function inodeOf(connector: AgentConnector, path: string): string | null {
  try {
    const { dev, ino } = statSync(storedPath(connector, path), { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    return !isAbsent(err);
  }
}

const isThere = (connector: AgentConnector, path: string): boolean => exists(path) || exists(storedPath(connector, path));

/** The files to read for a session. The agent can have deleted some since the last pass, and then the links are read. */
export function readablePaths(connector: AgentConnector, paths: string[]): string[] {
  if (!isSynced(connector) || paths.every((path) => isKeptPath(path) || isThere(connector, path))) return paths;
  const roots = syncedRoots();
  const links = paths.map((path) => (isKeptPath(path) ? path : counterpartOf(connector, roots, path)));
  // Both paths of a file are in the index for a moment, while a pass replaces one by the other.
  if (links.every((link) => link !== null && isThere(connector, link))) return [...new Set(links as string[])];
  return [...new Set(paths.map((path, i) => (!isThere(connector, path) && links[i] && isThere(connector, links[i]) ? links[i] : path)))];
}

/** In the order of the originals, which a deletion must not change. */
export function inOriginalOrder(connector: AgentConnector, paths: string[]): string[] {
  if (!paths.some(isKeptPath)) return paths;
  const roots = syncedRoots();
  const place = new Map(paths.map((path) => [path, isKeptPath(path) ? (counterpartOf(connector, roots, path) ?? path) : path]));
  return [...paths].sort((a, b) => (place.get(a)! < place.get(b)! ? -1 : 1));
}

function isSweepDue(pass: KeptPass, roots: Roots, key: string): boolean {
  if (owed || incomplete || deleteAll || deletions.size > 0) return true;
  if (!swept || swept.conn !== pass.conn || swept.key !== key || Date.now() - swept.atMs >= SWEEP_MS) return true;
  for (const [path, { connectorId }] of pass.indexed) {
    if (pass.originals.has(path) || isKeptPath(path) || connectorId === null || selection.replaced.has(path)) continue;
    const connector = connectorById(connectorId);
    if (connector.id !== connectorId || !roots.has(connectorId) || pass.inDoubt(connector, path)) continue;
    const link = counterpartOf(connector, roots, path);
    if (link && !selection.files.has(link)) return true;
  }
  if (selection.files.size === 0) return false;
  for (const [path, { connector }] of pass.originals) {
    if (pass.indexed.has(path) || selection.replaced.has(path)) continue;
    if (selection.originals.has(path) || selection.inodes.has(inodeOf(connector, path) ?? '')) return true;
  }
  for (const [path, { connector }] of selection.files) if (!isThere(connector, path)) return true;
  return false;
}

const companionsOf = new Map<string, string[]>();

/** What the links of a transcript hold that no other name of the files does. */
async function bytesOf({ connector, root, file }: KeptTranscript): Promise<number> {
  let companions = companionsOf.get(file.path);
  if (!companions) {
    // Some connectors read the transcript for them.
    await new Promise((resolve) => setImmediate(resolve));
    companionsOf.set(file.path, (companions = connector.sync.companions(file.path, root)));
  }
  let bytes = 0;
  for (const path of [storedPath(connector, file.path), ...companions]) {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st && st.nlink === 1) bytes += st.size;
  }
  return bytes;
}

async function bytesOfAll(transcripts: readonly KeptTranscript[]): Promise<number> {
  let bytes = 0;
  for (const t of transcripts) bytes += await bytesOf(t);
  return bytes;
}

export const keptUsedBytes = (): Promise<number> => bytesOfAll(selection.deleted);

function remove({ connector, root, file, original }: KeptTranscript): boolean {
  try {
    removeKept(connector, root, file.path, original);
    companionsOf.delete(file.path);
    return true;
  } catch (err) {
    console.warn(`claudescope: cannot delete the kept file ${file.path}:`, err);
    return false;
  }
}

const KNOWN_KEY = 'kept_unread';

async function readKnown(conn: DuckDBConnection): Promise<void> {
  if (storedKnown.has(conn)) return;
  const [row] = await queryRows(conn, `SELECT value FROM meta WHERE key = ${sqlString(KNOWN_KEY)}`);
  const value = String(row?.value ?? '[]');
  storedKnown.set(conn, value);
  try {
    for (const [path, { sessions, copyOf }] of JSON.parse(value) as [string, { sessions: [string, boolean][]; copyOf?: CopyOf }][]) {
      if (!known.has(path)) known.set(path, { sessions: new Map(sessions), ...(copyOf && { copyOf }) });
    }
  } catch {}
}

/** Kept files that are left out have no rows, and would be read after each start only to be left out again. */
async function storeKnown(conn: DuckDBConnection, leftOut: readonly Candidate[]): Promise<void> {
  const entries = leftOut.flatMap((c) => {
    const entry = known.get(c.file.path);
    return entry ? [[c.file.path, { sessions: [...entry.sessions], copyOf: entry.copyOf }]] : [];
  });
  const value = JSON.stringify(entries);
  if (storedKnown.get(conn) === value) return;
  await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(KNOWN_KEY)}, ${sqlString(value)})`);
  storedKnown.set(conn, value);
}

/** What each file of the index holds. A file without rows has an empty entry. */
async function readSessions(conn: DuckDBConnection): Promise<Map<string, Map<string, boolean>>> {
  const files = await queryRows(conn, 'SELECT path FROM files');
  const byPath = new Map(files.map((r) => [String(r.path), new Map<string, boolean>()]));
  const rows = await queryRows(
    conn,
    'SELECT file_path, session_id, bool_or(NOT is_sidechain) AS main FROM events GROUP BY file_path, session_id',
  );
  for (const r of rows) byPath.get(String(r.file_path))?.set(String(r.session_id), r.main === true);
  return byPath;
}

function findCandidates(
  pass: KeptPass,
  roots: Roots,
  indexed: ReadonlyMap<string, Sessions>,
  next: Selection,
): { candidates: Candidate[]; unlisted: KeptTranscript[] } {
  const candidates = new Map<string, Candidate>();
  const unlisted: KeptTranscript[] = [];
  for (const connector of connectors.filter(isSynced)) {
    const cache = ndjsonCache(connector.id);
    for (const source of roots.get(connector.id) ?? []) {
      const root = keptRootOf(connector, source);
      if (!exists(root.path)) continue;
      let files: DiscoveredFile[];
      try {
        files = connector.discover(root, (path) => next.unreadable.push(path));
      } catch (err) {
        console.warn(`claudescope: cannot list the kept files of ${connector.id}:`, err);
        next.failed.push(connector.id);
        continue;
      }
      for (const file of files) {
        const original = movedPath(root, source, file.path);
        if (!original) continue;
        const own = indexed.get(file.path);
        const fromIndex = own ?? indexed.get(original);
        const live = pass.originals.has(original);
        const inDoubt = pass.inDoubt(connector, original);
        // After a rebuild only the cache and the last selection still tell that a link was read.
        const cached = fromIndex ? undefined : cache.lastPrepared(file.path)?.sessionId;
        const wasRead = own !== undefined || cached !== undefined || selection.files.has(file.path);
        const gone = !live && (wasRead || (!inDoubt && !isThere(connector, original)));
        if (!live && !gone) {
          if (!inDoubt) unlisted.push({ connector, root, file, original });
          continue;
        }
        const sessions = fromIndex ?? known.get(file.path)?.sessions ?? (cached === undefined ? null : new Map([[cached, false]]));
        candidates.set(file.path, { connector, root, file, original, gone, sessions, fromIndex: fromIndex !== undefined });
      }
    }
  }
  return { candidates: [...candidates.values()], unlisted };
}

async function holdsAllOf(conn: DuckDBConnection, other: string, path: string): Promise<boolean> {
  const rowsOf = (file: string): string => `SELECT session_id, uuid, type, ts, text_content, output_tokens FROM events WHERE file_path = ${sqlString(file)}`;
  return (await queryRows(conn, `(${rowsOf(path)} EXCEPT ${rowsOf(other)}) LIMIT 1`)).length === 0;
}

function identityOf(connector: AgentConnector, path: string): { inode: string; size: number } | null {
  const inode = inodeOf(connector, path);
  const size = statSync(storedPath(connector, path), { throwIfNoEntry: false })?.size;
  return inode !== null && size !== undefined ? { inode, size } : null;
}

/** Deleted files whose rows are all in another file of the same name, such as one that the agent moved by a copy. */
async function findCopies(
  pass: KeptPass,
  candidates: readonly Candidate[],
  indexed: ReadonlyMap<string, Sessions>,
): Promise<Map<Candidate, CopyOf>> {
  const copies = new Map<Candidate, CopyOf>();
  const links = new Set(candidates.map((c) => c.file.path));
  const isStillThere = (connector: AgentConnector, { link, original, inode, size }: CopyOf): boolean => {
    const path = pass.originals.has(original) ? original : links.has(link) ? link : null;
    const now = path === null ? null : identityOf(connector, path);
    return now !== null && now.inode === inode && now.size >= size;
  };
  const byName = new Map<string, Candidate[]>();
  for (const c of candidates) {
    for (const session of c.sessions?.keys() ?? []) {
      const key = `${c.connector.id}\0${session}\0${basename(c.file.path)}`;
      byName.set(key, [...(byName.get(key) ?? []), c]);
    }
  }
  const rowsAt = (c: Candidate): string | undefined => [c.file.path, c.original].find((path) => indexed.get(path)?.size);
  for (const [key, same] of byName) {
    if (same.length < 2) byName.delete(key);
  }
  for (const c of candidates) {
    if (!c.gone) continue;
    const before = c.fromIndex ? undefined : known.get(c.file.path)?.copyOf;
    if (before && isStillThere(c.connector, before)) {
      copies.set(c, before);
      continue;
    }
    const path = rowsAt(c);
    if (!path) continue;
    const others = new Set([...c.sessions!.keys()].flatMap((s) => byName.get(`${c.connector.id}\0${s}\0${basename(c.file.path)}`) ?? []));
    for (const other of others) {
      const otherPath = rowsAt(other);
      if (other === c || copies.has(other) || !otherPath || !(await holdsAllOf(pass.conn, otherPath, path))) continue;
      const identity = identityOf(c.connector, pass.originals.has(other.original) ? other.original : other.file.path);
      if (!identity) continue;
      copies.set(c, { link: other.file.path, original: other.original, ...identity });
      break;
    }
  }
  return copies;
}

/** Deletes the sessions over a limit, the ones first that the agent deleted first. */
async function applyLimits(deleted: readonly Candidate[]): Promise<Set<Candidate>> {
  const removed = new Set<Candidate>();
  const maxAgeMs = keepMaxAgeDays() * DAY_MS;
  const maxBytes = keepMaxSizeMb() * 1024 * 1024;
  if (maxAgeMs === 0 && maxBytes === 0) return removed;
  const groups = new Map<string, Candidate[]>();
  for (const c of deleted) {
    const key = [...(c.sessions?.keys() ?? [])].sort()[0] ?? c.file.path;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  // Deleting the original changed the link count, and with it this time. The time of the last write would be past a
  // limit already when the agent deletes old sessions.
  const deletedAt = (group: Candidate[]): number =>
    Math.max(...group.map((c) => statSync(storedPath(c.connector, c.file.path), { throwIfNoEntry: false })?.ctimeMs ?? 0));
  const newestFirst = [...groups.values()].map((group) => ({ group, at: deletedAt(group) })).sort((a, b) => b.at - a.at);
  let total = 0;
  for (const { group, at } of newestFirst) {
    const bytes = maxBytes > 0 ? await bytesOfAll(group) : 0;
    // One that is over the limit alone must not push out all others.
    const fits = maxBytes === 0 || bytes <= maxBytes;
    if (fits) total += bytes;
    const tooOld = maxAgeMs > 0 && Date.now() - at > maxAgeMs;
    if (!tooOld && fits && (maxBytes === 0 || total <= maxBytes)) continue;
    for (const c of group) if (remove(c)) removed.add(c);
  }
  return removed;
}

/** After the agent has compressed or restored a file, the link is the last name of the old one, which takes space. */
async function relinkChanged(live: readonly Candidate[], roots: Roots): Promise<void> {
  for (const { connector, file, original } of live) {
    const compressed = connector.compressedFile?.(original) ?? null;
    if ((compressed === null) === ((connector.compressedFile?.(file.path) ?? null) === null)) continue;
    const isWhole = compressed === null || (await compressed.read().then(() => true, () => false));
    if (isWhole) linkTranscript(connector, roots.get(connector.id)!, original, true);
  }
}

async function sweep(pass: KeptPass, roots: Roots): Promise<Selection> {
  const next = emptySelection();
  await readKnown(pass.conn);
  const indexed = await readSessions(pass.conn);
  const found = findCandidates(pass, roots, indexed, next);
  let { candidates } = found;

  // Sessions whose main thread the agent still has, at least in part.
  const liveMain = new Set<string>();
  const noteMains = (sessions: Sessions | null | undefined): void => {
    for (const [session, main] of sessions ?? []) if (main) liveMain.add(session);
  };
  for (const [path, { connectorId }] of pass.indexed) {
    if (connectorId === null || isKeptPath(path) || !roots.has(connectorId)) continue;
    if (pass.originals.has(path) || pass.inDoubt(connectorById(connectorId), path)) noteMains(indexed.get(path));
  }
  for (const c of candidates) if (!c.gone) noteMains(c.sessions);
  const isDeleted = (c: Candidate): boolean => c.gone && ![...(c.sessions?.keys() ?? [])].some((s) => liveMain.has(s));

  if (candidates.some((c) => c.gone)) {
    // The agent has moved the file, and the link at its new path replaces this one.
    const inodes = new Set<string | null>();
    for (const [path, { connector }] of pass.originals) if (roots.has(connector.id)) inodes.add(inodeOf(connector, path));
    inodes.delete(null);
    candidates = candidates.filter((c) => !(c.gone && inodes.has(inodeOf(c.connector, c.file.path)) && remove(c)));
    const isAsked = (c: Candidate): boolean =>
      c.sessions !== null && (deleteAll || [...c.sessions.keys()].some((s) => deletions.has(s)));
    candidates = candidates.filter((c) => !(isDeleted(c) && isAsked(c) && remove(c)));
    const overLimit = await applyLimits(candidates.filter((c) => c.sessions !== null && isDeleted(c)));
    candidates = candidates.filter((c) => !overLimit.has(c));
  }

  const copies = await findCopies(pass, candidates, indexed);
  const goneMain = new Set<string>();
  for (const c of candidates) {
    if (c.gone && !copies.has(c)) for (const [session, main] of c.sessions ?? []) if (main) goneMain.add(session);
  }
  const selected = new Set<string>();
  const before = swept?.conn === pass.conn ? selection : emptySelection();
  owed = false;
  const select = (c: Candidate): void => {
    next.files.set(c.file.path, c);
    for (const session of c.sessions?.keys() ?? []) selected.add(session);
    // Its rows can tell otherwise. Once, because a load can fail every time.
    if (!c.fromIndex && !before.files.has(c.file.path)) owed = true;
  };
  for (const c of candidates) {
    if (!c.gone || copies.has(c)) continue;
    // A file of a run alone stays out while its main thread is read from the original: connectors would not find that.
    if (isDeleted(c) || [...c.sessions!.keys()].some((s) => goneMain.has(s))) select(c);
  }
  for (const c of candidates) {
    const sessions = [...(c.sessions?.keys() ?? [])];
    if (c.gone || !sessions.some((s) => selected.has(s)) || sessions.some((s) => liveMain.has(s))) continue;
    select(c);
    next.replaced.add(c.original);
  }
  for (const session of selected) if (!liveMain.has(session)) next.sessions.add(session);

  incomplete = next.unreadable.length > 0 || next.failed.length > 0;
  for (const [path, t] of next.failed.length > 0 ? before.files : []) {
    if (!next.failed.includes(t.connector.id) || next.files.has(path)) continue;
    next.files.set(path, t);
    if (before.replaced.has(t.original)) next.replaced.add(t.original);
  }

  if (keepingTurnedOff()) {
    forgetLinks();
    // The links of a session that has lost a file stay, or the file would be left without the rest later.
    const partly = new Set(candidates.flatMap((c) => (c.gone && !copies.has(c) ? [...(c.sessions?.keys() ?? [])] : [])));
    const isWhole = (c: Candidate): boolean =>
      !c.gone && c.sessions !== null && ![...c.sessions.keys()].some((s) => partly.has(s));
    for (const t of [...candidates.filter(isWhole), ...found.unlisted]) remove(t);
  }

  if (keepDeletedSessions()) await relinkChanged(candidates.filter((c) => !c.gone), roots);

  const nextKnown = new Map<string, Known>();
  for (const c of candidates) {
    if (c.gone && isThere(c.connector, c.file.path)) next.deleted.push(c);
    const copyOf = copies.get(c);
    if (c.sessions) nextKnown.set(c.file.path, { sessions: c.sessions, ...(copyOf && { copyOf }) });
  }
  known = nextKnown;
  await storeKnown(pass.conn, candidates.filter((c) => c.gone && !next.files.has(c.file.path)));
  for (const [path, { connector, original }] of next.files) {
    next.originals.add(original);
    const inode = inodeOf(connector, path);
    if (inode) next.inodes.add(inode);
  }
  return next;
}

/** Which kept files to index in this pass. Looks through all of them only when something can have changed. */
export async function selectKept(pass: KeptPass, roots: Roots): Promise<KeptSelection> {
  try {
    lstatSync(KEPT_DIR);
  } catch (err) {
    if (isAbsent(err)) {
      selection = emptySelection();
      swept = null;
      owed = false;
      incomplete = false;
      known.clear();
      deleteAll = false;
      deletions.clear();
      forgetLinks();
    } else {
      pass.unreadable(KEPT_DIR);
    }
    return selection;
  }
  const key = JSON.stringify([keepSettingsState(), [...roots]]);
  if (isSweepDue(pass, roots, key)) {
    const all = deleteAll;
    const asked = [...deletions];
    selection = await sweep(pass, roots);
    swept = { conn: pass.conn, key, atMs: Date.now() };
    if (all) deleteAll = false;
    for (const id of asked) deletions.delete(id);
  }
  for (const path of selection.unreadable) pass.unreadable(path);
  for (const id of selection.failed) pass.failed(id);
  return selection;
}
