import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { IndexingProgress, ReindexResponse } from '@claudescope/shared';
import { closeConnection, discardDbFiles, getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorById, connectors } from '../../connectors/registry.js';
import { pruneNdjsonCaches, writeAddedLines } from '../../connectors/ndjson-cache.js';
import type { AgentConnector, DiscoveredFile, SourceRoot } from '../../connectors/types.js';
import { localMachine } from '../../machine.js';
import { mirrorPlace } from '../../mirror-dirs.js';
import { electCanonicalEdits, refreshFileEdits } from './file-edits.js';
import { buildCostExpr, syncPricingTable } from './cost-sql.js';
import {
  deleteFileRows,
  detachRewrittenFile,
  loadAddedLines,
  loadFile,
  releaseShadowedCopies,
  sessionsOfFile,
  sessionsWithLostRows,
  type LoadedFile,
} from './load-file.js';
import {
  keepFilesOutdated,
  markFilesCurrent,
  markSessionFilesOutdated,
  markUnreadableFilesOutdated,
  outdatedFilesOf,
} from './outdated-files.js';
import { fileMachinesOf, hasRemoteMachine, refreshMachines, setFileMachines } from '../projects/machines.js';
import { isUnreadable as cannotRead } from '../../connectors/source-files.js';
import { KEPT_DIR } from '../../config.js';
import { isKeptPath } from '../../kept-paths.js';
import { keepDeletedSessions } from '../../settings.js';
import { retryDelayMs } from '../../util/retry-delay.js';
import { forgetMissingFailures, isSynced, linkTranscript, needsLink } from '../kept/links.js';
import { counterpartOf, isKeptSweepOwed, noteLoadedSessions, selectKept, syncedRoots } from '../kept/select.js';
import { refreshKeptSessions } from '../kept/sessions.js';
import { discoveryKey, mirrorRoots, repeatedCopies, scanMirror, type MachineFile } from './mirror-scan.js';
import {
  isWholeFile,
  noteReadPosition,
  pricingKey,
  readPositionOf,
  readTranscript,
  saveReadPositions,
  type ReadPosition,
} from './read-position.js';
import { fallbackTitlesStale } from './fallback-titles.js';
import { refreshSessionClients } from './session-clients.js';
import { electCanonicalUsage, electLoadedUsage, rebuildSessions } from './sessions-table.js';
import { updateSearchIndex } from './search-index.js';
import { tryScanFile } from '../secrets/scan.js';
import { addFindings, replaceFindings, saveScans, unscannedFiles } from '../secrets/store.js';
import { startPassTimer, type PassProfile } from './pass-profile.js';
import { loadPricing } from '../pricing/rates.js';
import { projectLinkInputsStale, refreshRemoteHomes } from '../projects/links.js';

let ready = false;
let inFlight: Promise<ReindexResponse> | null = null;
let progress: IndexingProgress | null = null;
let dataVersion = 0;

// File timestamps advance before finalize, so an idle pass may still owe a rebuild.
let derivedDirty = false;
// Connections on which every session has been derived once. Later passes can then derive only what they changed.
const fullyDerived = new WeakSet<DuckDBConnection>();
// Connections on which no load or removal has stopped halfway since the last check for its leftovers.
const intact = new WeakSet<DuckDBConnection>();
const pendingEditSessions = new Set<string>();
// Not pending: a write that always fails would make every pass a full one.
const failedEdits = new Map<string, { attempts: number; retryAtMs: number }>();
let relinkOwed = false;
// A pass already rebuilding sessions could clear a request it never saw.
let relinkRequested = false;
// Files whose rows another version of the app wrote. Each pass reads a slice of them again, and the
// lifecycle asks for passes until none is left.
let outdatedLeft = 0;
let reloadedCount = 0;
let unscannedLeft = 0;
let unlinkedLeft = 0;
// Until the sessions that count as kept are derived again. A pass can stop before that.
let keptChanged = false;
const failedScans = new Map<string, { attempts: number; retryAtMs: number }>();
// Marked as current only after finalize: a crash in between would leave their derived rows old.
const loadedPaths = new Map<string, string | null>();
let failNextFinalize = false;
export function failNextFinalizeForTests(): void {
  failNextFinalize = true;
}

// Repeated failures on large files would stall every query on the shared connection.
const failedLoads = new Map<
  string,
  {
    mtime: number;
    size: number;
    connectorId: string;
    machineId: string;
    attempts: number;
    retryAtMs: number;
    /** Whether the session of its last load was compared with what the file holds now. */
    sessionChecked: boolean;
    /** A check that could not read the file is repeated in the next pass, then ever later, as it can be slow. */
    checks: number;
    checkAtMs: number;
  }
>();
type MissingText = Map<
  string,
  { mtime: number; size: number; denied: string[]; allDenied: boolean; attempts: number; retryAtMs: number }
>;
// Files whose rows lack the text of another file that could not be read. Their row in `files` stays outdated, so that
// a restart loads them again too.
const partialLoads: MissingText = new Map();
// Files whose last scan lacked such text. They stay unscanned, also after a restart.
const partialScans: MissingText = new Map();

function noteMissingText(partials: MissingText, file: MachineFile, unread: string[]): void {
  if (unread.length === 0) {
    partials.delete(file.path);
    return;
  }
  const prior = partials.get(file.path);
  const attempts = prior && prior.mtime === file.mtimeMs && prior.size === file.size ? prior.attempts + 1 : 1;
  const denied = unread.filter(cannotRead);
  partials.set(file.path, {
    mtime: file.mtimeMs,
    size: file.size,
    denied,
    allDenied: denied.length === unread.length,
    attempts,
    retryAtMs: Date.now() + retryDelayMs(attempts),
  });
}

/** Whether another attempt would miss the same text. After a read error that is not about access, only time can tell. */
function isWaitingForText(partials: MissingText, path: string): boolean {
  const partial = partials.get(path);
  if (!partial || !partial.denied.every(cannotRead)) return false;
  return partial.allDenied || Date.now() < partial.retryAtMs;
}

export function expireFailedLoadBackoffForTests(): void {
  for (const metas of [failedLoads, failedEdits, partialLoads, partialScans]) {
    for (const meta of metas.values()) meta.retryAtMs = 0;
  }
  for (const meta of failedLoads.values()) meta.checkAtMs = 0;
}

// In every pass the same path would be reported again.
const warnedUnreadable = new Set<string>();
function warnUnreadable(paths: ReadonlySet<string>): void {
  for (const path of warnedUnreadable) if (!paths.has(path)) warnedUnreadable.delete(path);
  for (const path of paths) {
    if (warnedUnreadable.has(path)) continue;
    warnedUnreadable.add(path);
    console.warn(`claudescope: cannot read ${path}; keeping what was indexed from it`);
  }
}

const PARTIAL_REBUILD_MS = Number(process.env.PARTIAL_REBUILD_MS ?? 3000);

const LINK_SLICE_MS = 500;

const RELOAD_SLICE_MS = Number(process.env.RELOAD_SLICE_MS ?? 10_000);

// A pass that found no change updates the search index only once per process, in case the last process
// stopped before its update was complete.
let searchIndexChecked = false;

export function isIndexReady(): boolean {
  return ready;
}

export function isReindexInFlight(): boolean {
  return inFlight !== null;
}

export function hasOutdatedFiles(): boolean {
  return outdatedLeft > 0;
}

/** Whether files wait for a secret scan that can be done now. Each pass scans a slice of them. */
export function hasUnscannedFiles(): boolean {
  return unscannedLeft > 0;
}

/** Whether kept files need another pass: transcripts that wait for a link, or a selection that is not final. */
export function hasKeptWork(): boolean {
  return unlinkedLeft > 0 || isKeptSweepOwed();
}

export const unlinkedCount = (): number => unlinkedLeft;

let rebuilding = false;
export function isRebuildInFlight(): boolean {
  return rebuilding;
}

let lastPass: ReindexResponse | null = null;
let lastPassAt: string | null = null;
export function getLastPass(): ReindexResponse | null {
  return lastPass;
}
export function getLastPassAt(): string | null {
  return lastPassAt;
}
function stampLastPass(res: ReindexResponse): ReindexResponse {
  lastPass = res;
  lastPassAt = new Date().toISOString();
  return res;
}

let onPass: ((pass: PassProfile) => void) | null = null;
/** Called after every pass that did more than look for changes, whoever asked for it. */
export function setPassListener(listener: ((pass: PassProfile) => void) | null): void {
  onPass = listener;
}

export function getIndexProgress(): IndexingProgress | null {
  return progress;
}

export function getDataVersion(): number {
  return dataVersion;
}

// `fresh` starts a new pass after a running one, which may have looked at the files too early.
export async function reindex(opts?: { fresh?: boolean }): Promise<ReindexResponse> {
  if (inFlight) {
    if (opts?.fresh) return inFlight.then(() => reindex(opts), () => reindex(opts));
    return inFlight;
  }
  const pass = doReindex().then(stampLastPass);
  inFlight = pass;
  try {
    return await pass;
  } finally {
    if (inFlight === pass) inFlight = null;
  }
}

export async function requestRelink(): Promise<void> {
  relinkRequested = true;
  const stale = inFlight;
  for (;;) {
    const current = inFlight;
    if (current === null) {
      await reindex();
      return;
    }
    if (current !== stale) {
      await current;
      return;
    }
    await current.catch(() => {});
  }
}

export async function rebuildIndex(): Promise<ReindexResponse> {
  if (rebuilding && inFlight) return inFlight;
  const prior = inFlight;
  rebuilding = true;
  const run = (async (): Promise<ReindexResponse> => {
    if (prior) await prior.catch(() => {});
    ready = false;
    try {
      await closeConnection();
      discardDbFiles();
      await getConnection();
      failedLoads.clear();
      partialLoads.clear();
      partialScans.clear();
      failedEdits.clear();
      outdatedLeft = 0;
      reloadedCount = 0;
      loadedPaths.clear();
      unscannedLeft = 0;
      failedScans.clear();
      return stampLastPass(await doReindex());
    } finally {
      rebuilding = false;
    }
  })();
  inFlight = run;
  try {
    return await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}

// Keeps the files of a session together: its file edits stay old until the last one has been read.
function newestSessionsFirst<T extends { file: MachineFile }>(files: T[], sessionOf: (path: string) => string): T[] {
  const bySession = new Map<string, T[]>();
  for (const f of files) {
    const session = sessionOf(f.file.path);
    const group = bySession.get(session);
    if (group) group.push(f);
    else bySession.set(session, [f]);
  }
  const newest = (group: T[]): number => group.reduce((max, f) => Math.max(max, f.file.mtimeMs), -Infinity);
  return [...bySession.values()]
    .map((group) => ({ group, mtime: newest(group) }))
    .sort((a, b) => b.mtime - a.mtime)
    .flatMap(({ group }) => group);
}

interface LoadContext {
  conn: DuckDBConnection;
  costExpr: string;
  localId: string;
  shadowCheck: boolean;
  scanSecrets: boolean;
}

/** `from` is where the last load ended, if its rows can still be trusted. Any doubt gives a full load. */
async function loadTranscript(
  { conn, costExpr, localId, shadowCheck, scanSecrets }: LoadContext,
  connector: AgentConnector,
  file: MachineFile,
  from: ReadPosition | null,
): Promise<{ loaded: LoadedFile; end: ReadPosition | null }> {
  if (!connector.transcriptSql) {
    return { loaded: await loadFile(conn, connector, file, costExpr, localId, shadowCheck, scanSecrets), end: null };
  }
  const read = await readTranscript(file.path, from);
  if (read.added) {
    const lines = writeAddedLines(connector.id, read.added);
    try {
      const loaded = await loadAddedLines(conn, connector, file, lines, costExpr, localId, shadowCheck, scanSecrets);
      if (loaded) return { loaded, end: { ...read.end, events: from!.events + loaded.written } };
    } finally {
      rmSync(lines, { force: true });
    }
  }
  const loaded = await loadFile(conn, connector, file, costExpr, localId, shadowCheck, scanSecrets);
  // Sessions left to another machine's copy may come back, and only a full load brings their rows.
  const complete = loaded.lost.length === 0 && (await isWholeFile(read, file.path));
  return { loaded, end: complete ? { ...read.end, events: loaded.written } : null };
}

/**
 * Scans files for secrets, at least one and then until `until`. Without it, only counts them. The index must hold
 * the files as they are on disk. Returns how many it scanned.
 */
async function scanSlice(
  conn: DuckDBConnection,
  files: { file: MachineFile; connector: AgentConnector }[],
  until: number | null,
): Promise<number> {
  const waiting = await unscannedFiles(conn);
  const due = files
    .filter(
      ({ file }) =>
        waiting.has(file.path) &&
        Date.now() >= (failedScans.get(file.path)?.retryAtMs ?? 0) &&
        !isWaitingForText(partialScans, file.path),
    )
    .sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
  unscannedLeft = due.length;
  if (until === null) return 0;
  let done = 0;
  for (const { file, connector } of due) {
    if (done > 0 && Date.now() >= until) break;
    const scan = await tryScanFile(connector, file.path);
    if (scan) {
      // Without all the text, a finding that is missing now can still be true.
      const store = scan.unread.length > 0 ? addFindings : replaceFindings;
      await store(conn, file.path, scan.findings);
      noteMissingText(partialScans, file, scan.unread);
      failedScans.delete(file.path);
    } else {
      const attempts = (failedScans.get(file.path)?.attempts ?? 0) + 1;
      failedScans.set(file.path, { attempts, retryAtMs: Date.now() + retryDelayMs(attempts) });
    }
    done += 1;
    unscannedLeft -= 1;
  }
  await saveScans(conn);
  return done;
}

async function doReindex(): Promise<ReindexResponse> {
  const start = Date.now();
  const timer = startPassTimer();
  // It scans nothing for secrets, so that the index serves sooner.
  const firstPass = !ready;
  if (relinkRequested) {
    relinkRequested = false;
    relinkOwed = true;
  }
  const conn = await getConnection();
  const pricing = loadPricing();
  const costExpr = buildCostExpr(pricing);
  let ratesKey = '';
  let pricingSynced = false;
  const ensurePricingTable = async (): Promise<void> => {
    if (pricingSynced) return;
    await syncPricingTable(conn, pricing);
    ratesKey = pricingKey(pricing);
    pricingSynced = true;
  };

  // A failed discovery must preserve both indexed rows and cached transcripts.
  const local = localMachine();
  const mirror = scanMirror(local.id);
  const discoveredByPath = new Map<string, { file: MachineFile; connector: AgentConnector }>();
  const failedDiscovery = new Set<string>();
  const unreadable = new Set<string>();
  const reportUnreadable = (path: string): void => {
    unreadable.add(path);
  };
  const isUnreadable = (path: string): boolean => {
    if (unreadable.size === 0) return false;
    for (let at = path; ; at = dirname(at)) {
      if (unreadable.has(at)) return true;
      if (dirname(at) === at) return false;
    }
  };
  const discoverMachine = (
    connector: AgentConnector,
    machineId: string,
    place: string,
    roots: () => SourceRoot[],
  ): void => {
    try {
      const files: MachineFile[] = [];
      for (const root of roots()) {
        for (const file of connector.discover(root, reportUnreadable)) files.push({ ...file, machineId });
      }
      for (const file of files) {
        if (machineId !== local.id && discoveredByPath.has(file.path)) continue;
        discoveredByPath.set(file.path, { file, connector });
      }
    } catch (err) {
      failedDiscovery.add(discoveryKey(connector.id, place));
      const where = machineId === local.id ? '' : ` (mirror machine ${machineId})`;
      console.warn(
        `claudescope: ${connector.id} discovery failed${where}; preserving its indexed sessions this pass:`,
        err,
      );
    }
  };
  for (const connector of connectors) {
    discoverMachine(connector, local.id, local.id, () => connector.roots());
    if (!connector.sync) continue;
    for (const { machineId, dir } of mirror.copies) {
      discoverMachine(connector, machineId, dir, () => mirrorRoots(connector, dir, reportUnreadable));
    }
  }

  const scannedDirs = new Set(mirror.copies.map((c) => c.dir));
  let repeated: ReadonlySet<string> = new Set();
  const preserved = (path: string, connectorId: string | null, machineId: string | null): boolean => {
    if (repeated.has(path)) return false;
    if (isUnreadable(path)) return true;
    let place = isKeptPath(path) ? KEPT_DIR : local.id;
    if (machineId !== null && machineId !== local.id) {
      if (mirror.inDoubt(path)) return true;
      const dir = mirrorPlace(path)?.machineDir;
      if (dir !== undefined && scannedDirs.has(dir)) place = dir;
    }
    return connectorId !== null && failedDiscovery.has(discoveryKey(connectorId, place));
  };

  const outdatedFiles = await outdatedFilesOf(conn);
  const knownMachines = fileMachinesOf(conn);
  // An index from before the column existed holds this machine's files only.
  if (!knownMachines) await conn.run(`UPDATE files SET machine_id = ${sqlString(local.id)} WHERE machine_id IS NULL`);
  const existingRows = await queryRows(
    conn,
    knownMachines
      ? 'SELECT path, mtime_ms, size_bytes, connector_id FROM files'
      : 'SELECT path, mtime_ms, size_bytes, connector_id, machine_id FROM files',
  );
  const machineOfFile = knownMachines ?? new Map<string, string>();
  if (!knownMachines) {
    for (const r of existingRows) {
      if (r.machine_id != null) machineOfFile.set(String(r.path), String(r.machine_id));
    }
    setFileMachines(conn, machineOfFile);
  }
  const existing = new Map<
    string,
    { mtime: number; size: number; connectorId: string | null; machineId: string | null }
  >();
  for (const r of existingRows) {
    existing.set(String(r.path), {
      mtime: Number(r.mtime_ms),
      size: Number(r.size_bytes),
      connectorId: r.connector_id != null ? String(r.connector_id) : null,
      machineId: machineOfFile.get(String(r.path)) ?? null,
    });
  }
  const keptRoots = syncedRoots();
  const originals = new Map([...discoveredByPath].filter(([, { file }]) => file.machineId === local.id));
  const kept = await selectKept(
    {
      conn,
      originals,
      indexed: existing,
      inDoubt: (connector, path) => isUnreadable(path) || failedDiscovery.has(discoveryKey(connector.id, local.id)),
      unreadable: reportUnreadable,
      failed: (connectorId) => failedDiscovery.add(discoveryKey(connectorId, KEPT_DIR)),
    },
    keptRoots,
  );
  for (const path of kept.replaced) discoveredByPath.delete(path);
  for (const [path, { file, connector }] of kept.files) {
    discoveredByPath.set(path, { file: { ...file, machineId: local.id }, connector });
  }
  warnUnreadable(unreadable);
  const keeping = keepDeletedSessions();
  if (keeping) forgetMissingFailures((path) => originals.has(path));

  if (mirror.overlap) {
    const candidates: DiscoveredFile[] = [];
    for (const { file } of discoveredByPath.values()) if (file.machineId !== local.id) candidates.push(file);
    // An indexed copy that stays because its mirror could not be read competes too.
    for (const [path, m] of existing) {
      if (m.machineId === local.id || discoveredByPath.has(path) || !preserved(path, m.connectorId, m.machineId)) continue;
      candidates.push({ path, mtimeMs: m.mtime, size: m.size });
    }
    repeated = repeatedCopies(candidates);
    for (const path of repeated) discoveredByPath.delete(path);
  }
  const discovered = [...discoveredByPath.values()];
  const multiMachine =
    discovered.some(({ file }) => file.machineId !== local.id) ||
    [...existing.values()].some((m) => m.machineId !== local.id);

  const liveByAgent = new Map<string, string[]>(connectors.map((c) => [c.id, []]));
  for (const { file, connector } of discovered) liveByAgent.get(connector.id)!.push(file.path);
  for (const [path, meta] of existing) {
    if (meta.connectorId !== null && preserved(path, meta.connectorId, meta.machineId)) {
      liveByAgent.get(meta.connectorId)?.push(path);
    }
  }
  const prunedCacheFiles = pruneNdjsonCaches(liveByAgent);
  if (prunedCacheFiles > 0) {
    console.warn(`claudescope: pruned ${prunedCacheFiles} stale normalize-cache file(s)`);
  }

  const machinesChanged = await refreshMachines(conn, local, mirror);
  if (machinesChanged) dataVersion += 1;
  if (await refreshSessionClients(conn)) dataVersion += 1;
  const homesChanged = await refreshRemoteHomes(
    conn,
    mirror.machines,
    (id) => mirror.unreadable || mirror.failedMachines.has(id),
  );
  if (homesChanged || (await projectLinkInputsStale(conn, hasRemoteMachine()))) relinkOwed = true;
  if (await fallbackTitlesStale(conn)) relinkOwed = true;

  const discoveredPaths = new Set(discovered.map((d) => d.file.path));

  const editSessions = new Set<string>();

  let unrecorded: string[] = [];
  if (!intact.has(conn)) {
    unrecorded = (
      await queryRows(
        conn,
        'SELECT DISTINCT file_path FROM events WHERE file_path NOT IN (SELECT path FROM files)',
      )
    ).map((r) => String(r.file_path));
    // Read again if the file is still there, else removed below.
    for (const path of unrecorded) {
      existing.set(path, { mtime: -1, size: -1, connectorId: null, machineId: null });
    }
    for (const p of await releaseShadowedCopies(conn)) {
      const prev = existing.get(p);
      if (prev) prev.mtime = -1;
    }
  }
  intact.delete(conn);

  let removed = 0;
  const removeFile = async (path: string): Promise<void> => {
    const gone = await sessionsOfFile(conn, path);
    // Noted before the first delete, because a write that fails here ends the pass.
    derivedDirty = true;
    if (isKeptPath(path)) keptChanged = true;
    for (const s of gone) pendingEditSessions.add(s);
    await deleteFileRows(conn, path);
    partialLoads.delete(path);
    partialScans.delete(path);
    for (const p of await releaseShadowedCopies(conn, gone)) {
      const prev = existing.get(p);
      if (prev) prev.mtime = -1;
    }
    removed += 1;
  };
  // A file whose session is now read from another path keeps its rows until that one is loaded.
  const replacedBy = new Map<string, string>();
  for (const [path, meta] of existing) {
    if (discoveredPaths.has(path) || preserved(path, meta.connectorId, meta.machineId)) continue;
    const other =
      meta.connectorId !== null && keptRoots.has(meta.connectorId)
        ? counterpartOf(connectorById(meta.connectorId), keptRoots, path)
        : null;
    if (other !== null && discoveredPaths.has(other) && !existing.has(other)) replacedBy.set(other, path);
    else await removeFile(path);
  }

  for (const [path, meta] of failedLoads) {
    if (!discoveredPaths.has(path) && !preserved(path, meta.connectorId, meta.machineId)) failedLoads.delete(path);
  }
  const loadable = discovered.filter(({ file }) => {
    const knownFailure = failedLoads.get(file.path);
    return !(
      knownFailure &&
      knownFailure.mtime === file.mtimeMs &&
      knownFailure.size === file.size &&
      Date.now() < knownFailure.retryAtMs
    );
  });
  const isUnchanged = ({ file }: { file: MachineFile }): boolean => {
    const prev = existing.get(file.path);
    return (
      prev !== undefined &&
      prev.mtime === file.mtimeMs &&
      prev.size === file.size &&
      prev.machineId === file.machineId
    );
  };
  const changed = loadable.filter((d) => !isUnchanged(d));
  const outdated = newestSessionsFirst(
    loadable.filter(
      (d) =>
        outdatedFiles.has(d.file.path) &&
        isUnchanged(d) &&
        !loadedPaths.has(d.file.path) &&
        !isWaitingForText(partialLoads, d.file.path),
    ),
    (path) => outdatedFiles.get(path)!,
  );
  // The first pass leaves them, so that the old index serves at once; its sessions may miss new columns.
  const reloads = ready ? outdated : [];
  if (reloads.length < outdated.length) relinkOwed = true;
  outdatedLeft = outdated.length;

  for (const [s, { retryAtMs }] of failedEdits) {
    if (Date.now() < retryAtMs) continue;
    pendingEditSessions.add(s);
    derivedDirty = true;
  }

  const queue = [...changed, ...reloads];
  let onlyLoads =
    fullyDerived.has(conn) && !derivedDirty && !relinkOwed && removed === 0 && reloads.length === 0;
  const touchedSessions = new Set<string>();
  const lostCalls: string[] = [];
  if (queue.length > 0) derivedDirty = true;

  let reindexed = 0;
  let failed = 0;
  if (queue.length > 0) {
    progress = {
      processed: reloadedCount,
      total: reloadedCount + queue.length,
      ...(reloads.length > 0 ? { reload: true as const } : {}),
    };
  }
  let lastPartialRebuild = start;
  timer.end('scan');
  const loadedNow = new Set<string>();
  const scanSecrets = async (): Promise<number> => {
    const files = discovered.filter((d) => loadedNow.has(d.file.path) || isUnchanged(d));
    // An outdated file is scanned when it is read again.
    const now = !firstPass && outdatedLeft === 0;
    const scanned = await scanSlice(conn, files, now ? start + RELOAD_SLICE_MS : null);
    if (scanned > 0) timer.end('secrets');
    return scanned;
  };
  const linkSlice = (): void => {
    unlinkedLeft = 0;
    if (!keeping) return;
    const waiting = discovered.filter(
      (d) =>
        originals.has(d.file.path) &&
        keptRoots.has(d.connector.id) &&
        needsLink(d.connector, keptRoots.get(d.connector.id)!, d.file.path) &&
        (loadedNow.has(d.file.path) || isUnchanged(d)),
    );
    const until = Date.now() + LINK_SLICE_MS;
    for (const [i, { file, connector }] of waiting.entries()) {
      if (firstPass || (i > 0 && Date.now() >= until)) {
        unlinkedLeft = waiting.length - i;
        return;
      }
      if (isSynced(connector)) linkTranscript(connector, keptRoots.get(connector.id)!, file.path, loadedNow.has(file.path));
    }
  };
  // Extracting the edits of a session reads all its files, so a session waits for its last slice.
  const unfinished = new Set<string>();
  try {
    for (const [i, { file, connector }] of queue.entries()) {
      const isReload = i >= changed.length;
      if (isReload && i > changed.length && Date.now() - start >= RELOAD_SLICE_MS) {
        for (const rest of queue.slice(i)) unfinished.add(outdatedFiles.get(rest.file.path)!);
        break;
      }
      try {
        await ensurePricingTable();
        const trusted =
          connector.transcriptSql !== undefined &&
          !outdatedFiles.has(file.path) &&
          existing.get(file.path)?.machineId === file.machineId;
        const { loaded, end } = await loadTranscript(
          { conn, costExpr, localId: local.id, shadowCheck: multiMachine, scanSecrets: !firstPass },
          connector,
          file,
          trusted ? await readPositionOf(conn, file.path, ratesKey) : null,
        );
        for (const s of [...loaded.lost, ...loaded.beaten, ...loaded.previous]) editSessions.add(s);
        if (loaded.beaten.length > 0) onlyLoads = false;
        for (const s of [...loaded.previous, ...loaded.stored]) touchedSessions.add(s);
        for (const id of loaded.lostCalls) lostCalls.push(id);
        const after = (
          await queryRows(conn, `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(file.path)} ORDER BY session_id`)
        ).map((r) => String(r.session_id ?? ''));
        if (multiMachine) {
          const kept = new Set(after);
          for (const p of await releaseShadowedCopies(conn, loaded.previous.filter((s) => !kept.has(s)))) {
            const prev = existing.get(p);
            if (prev) prev.mtime = -1;
          }
        }

        const sessionId = after[0] ?? null;
        if (sessionId) editSessions.add(sessionId);
        const cwdRows = await queryRows(
          conn,
          `SELECT cwd FROM events WHERE file_path = ${sqlString(file.path)} AND cwd IS NOT NULL
           ORDER BY ts NULLS LAST, uuid LIMIT 1`,
        );
        const cwd = cwdRows.length > 0 ? String(cwdRows[0]?.cwd ?? '') : null;

        if (isKeptPath(file.path)) {
          keptChanged = true;
        } else if (file.machineId === local.id) {
          noteLoadedSessions(after);
          if (keeping && isSynced(connector)) linkTranscript(connector, keptRoots.get(connector.id)!, file.path, true);
        }

        await conn.run(`
          INSERT OR REPLACE INTO files (path, mtime_ms, size_bytes, session_id, project_cwd, connector_id, indexed_at, machine_id)
          VALUES (${sqlString(file.path)}, ${file.mtimeMs}, ${file.size},
                  ${sessionId ? sqlString(sessionId) : 'NULL'},
                  ${cwd ? sqlString(cwd) : 'NULL'}, ${sqlString(connector.id)}, NULL,
                  ${sqlString(file.machineId)})
        `);
        if (end) noteReadPosition(conn, file.path, end);
        machineOfFile.set(file.path, file.machineId);
        loadedPaths.set(file.path, sessionId);
        loadedNow.add(file.path);
        reindexed += 1;
        failedLoads.delete(file.path);
        const replaced = replacedBy.get(file.path);
        if (replaced !== undefined) {
          onlyLoads = false;
          await removeFile(replaced);
        }
        noteMissingText(partialLoads, file, loaded.unread);
        // The first pass did not scan it.
        noteMissingText(partialScans, file, firstPass ? [] : loaded.unread);

        if (!ready && Date.now() - lastPartialRebuild >= PARTIAL_REBUILD_MS) {
          await electCanonicalUsage(conn);
          await rebuildSessions(conn, local.id);
          lastPartialRebuild = Date.now();
          dataVersion += 1;
        }
      } catch (err) {
        failed += 1;
        const prior = failedLoads.get(file.path);
        const attempts =
          prior && prior.mtime === file.mtimeMs && prior.size === file.size ? prior.attempts + 1 : 1;
        failedLoads.set(file.path, {
          mtime: file.mtimeMs,
          size: file.size,
          connectorId: connector.id,
          machineId: file.machineId,
          attempts,
          retryAtMs: Date.now() + retryDelayMs(attempts),
          sessionChecked: false,
          checks: 0,
          checkAtMs: 0,
        });
        console.warn(`claudescope: skipping unreadable transcript ${file.path}:`, err);
        for (const s of await sessionsWithLostRows(conn, file.path).catch(() => [])) editSessions.add(s);
      } finally {
        if (progress) progress.processed += 1;
        if (isReload) {
          reloadedCount += 1;
          outdatedLeft -= 1;
        }
      }
    }
    if (queue.length > 0) timer.end('load');

    // A file that waits for its next attempt, or that cannot be read, still has its leftovers.
    if (failed === 0 && !unrecorded.some((path) => failedLoads.has(path) || isUnreadable(path))) intact.add(conn);

    // Again in later passes, because a file that could not be read when its load failed may be readable now.
    for (const [path, meta] of failedLoads) {
      if (meta.sessionChecked || Date.now() < meta.checkAtMs) continue;
      const check = await detachRewrittenFile(conn, connectorById(meta.connectorId), path).catch(() => null);
      meta.sessionChecked = check?.known ?? false;
      meta.checks += 1;
      if (meta.checks > 1) meta.checkAtMs = Date.now() + retryDelayMs(meta.checks - 1);
      if (check?.detached) {
        derivedDirty = true;
        onlyLoads = false;
      }
    }

    if (reindexed === 0 && removed === 0 && failed === 0 && !derivedDirty) {
      const relinked = relinkOwed;
      if (relinkOwed) {
        await rebuildSessions(conn, local.id);
        relinkOwed = false;
        dataVersion += 1;
        timer.end('sessions');
      }
      // The first build after an upgrade takes seconds, and only ranked search needs it.
      ready = true;
      const searchChecked = searchIndexChecked;
      if (!searchIndexChecked) {
        await updateSearchIndex(conn);
        searchIndexChecked = true;
        timer.end('search');
      }
      await refreshKeptSessions(conn, false);
      linkSlice();
      const scanned = await scanSecrets();
      if (scanned > 0) dataVersion += 1;
      const result = { reindexed, failed, durationMs: Date.now() - start };
      if (relinked || !searchChecked || scanned > 0) onPass?.(timer.profile(result, { removed, sessions: relinked ? null : 0 }));
      return result;
    }

    for (const s of editSessions) pendingEditSessions.add(s);
    await saveReadPositions(conn, ratesKey);
    await saveScans(conn);

    if (failNextFinalize) {
      failNextFinalize = false;
      throw new Error('injected finalize failure');
    }

    let only: string[] | null = null;
    if (onlyLoads && failed === 0) {
      const sharing = await electLoadedUsage(conn, [...loadedPaths.keys()], lostCalls);
      only = [...new Set([...touchedSessions, ...sharing])];
    } else {
      await electCanonicalUsage(conn);
    }
    timer.end('usage');
    const finished = [...pendingEditSessions].filter((s) => !unfinished.has(s));
    const edits = await refreshFileEdits(conn, finished);
    for (const s of finished) {
      if (!edits.failed.has(s)) {
        failedEdits.delete(s);
        continue;
      }
      const attempts = (failedEdits.get(s)?.attempts ?? 0) + 1;
      failedEdits.set(s, { attempts, retryAtMs: Date.now() + retryDelayMs(attempts) });
    }
    // A restart forgets the failed edits, so it has to load their files again.
    for (const [path, s] of await markSessionFilesOutdated(conn, [...edits.failed])) loadedPaths.set(path, s);
    if (edits.written) await markUnreadableFilesOutdated(conn, finished);
    if (edits.written || only === null) await electCanonicalEdits(conn);
    timer.end('edits');
    await rebuildSessions(conn, local.id, only);
    await refreshKeptSessions(conn, keptChanged);
    keptChanged = false;
    timer.end('sessions');
    relinkOwed = false;
    ready = true;
    await updateSearchIndex(conn);
    searchIndexChecked = true;
    timer.end('search');

    const done = [...loadedPaths].filter(([, s]) => s === null || !(unfinished.has(s) || failedEdits.has(s)));
    await markFilesCurrent(conn, done.flatMap(([path]) => (partialLoads.has(path) ? [] : [path])));
    keepFilesOutdated(conn, new Map(done.flatMap(([path, s]) => (partialLoads.has(path) ? [[path, s ?? '']] : []))));
    for (const [path] of done) loadedPaths.delete(path);
    for (const s of finished) pendingEditSessions.delete(s);
    derivedDirty = pendingEditSessions.size > 0;
    if (only === null) fullyDerived.add(conn);
    timer.end('finish');
    dataVersion += 1;
    linkSlice();
    if ((await scanSecrets()) > 0) dataVersion += 1;

    const result = { reindexed, failed, durationMs: Date.now() - start };
    onPass?.(timer.profile(result, { removed, sessions: only?.length ?? null }));
    return result;
  } finally {
    progress = null;
    if (outdatedLeft === 0) reloadedCount = 0;
  }
}
