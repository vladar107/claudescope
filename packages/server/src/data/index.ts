import type { DuckDBConnection } from '@duckdb/node-api';
import type { IndexingProgress, ReindexResponse } from '@claudescope/shared';
import { closeConnection, discardDbFiles, getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { connectors } from '../connectors/registry.js';
import { pruneNdjsonCaches } from '../connectors/ndjson-cache.js';
import type { AgentConnector, SourceRoot } from '../connectors/types.js';
import { localMachine } from '../machine.js';
import { electCanonicalEdits, refreshFileEdits } from './file-edits.js';
import { buildCostExpr, syncPricingTable } from './indexing/cost-sql.js';
import { rebuildFtsIndex } from './indexing/fts-index.js';
import { deleteFileRows, loadFile, releaseShadowedCopies } from './indexing/load-file.js';
import { fileMachinesOf, hasRemoteMachine, refreshMachines, setFileMachines } from './indexing/machines.js';
import { discoveryKey, mirrorRoots, scanMirror, type MachineFile } from './indexing/mirror-scan.js';
import { electCanonicalUsage, rebuildSessions } from './indexing/sessions-table.js';
import { loadPricing } from './pricing.js';
import { projectLinkInputsStale, refreshRemoteHomes } from './project-links.js';

export { getKnownMachines, resetKnownMachinesForTests, seedKnownMachines, type KnownMachine } from './indexing/machines.js';

let ready = false;
let inFlight: Promise<ReindexResponse> | null = null;
let progress: IndexingProgress | null = null;
let dataVersion = 0;

// File timestamps advance before finalize, so an idle pass may still owe a rebuild.
let derivedDirty = false;
let pendingEditSessions = new Set<string>();
let relinkOwed = false;
// A pass already rebuilding sessions could clear a request it never saw.
let relinkRequested = false;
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
  }
>();
const FAILED_LOAD_BASE_DELAY_MS = 60_000;
const FAILED_LOAD_MAX_DELAY_MS = 3_600_000;

export function expireFailedLoadBackoffForTests(): void {
  for (const meta of failedLoads.values()) meta.retryAtMs = 0;
}

const PARTIAL_REBUILD_MS = Number(process.env.PARTIAL_REBUILD_MS ?? 3000);

const FTS_REBUILD_MIN_INTERVAL_MS = (() => {
  const raw = Number(process.env.FTS_REBUILD_MIN_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 60_000;
})();
let lastFtsRebuildAt = 0;
let ftsStale: boolean | null = null;

export function isIndexReady(): boolean {
  return ready;
}

export function isReindexInFlight(): boolean {
  return inFlight !== null;
}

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

export function getIndexProgress(): IndexingProgress | null {
  return progress;
}

export function getDataVersion(): number {
  return dataVersion;
}

async function refreshFts(conn: DuckDBConnection): Promise<void> {
  await rebuildFtsIndex(conn);
  ftsStale = false;
  lastFtsRebuildAt = Date.now();
}

export async function reindex(opts?: { flushFts?: boolean }): Promise<ReindexResponse> {
  if (inFlight) {
    if (opts?.flushFts) return inFlight.then(() => reindex(opts), () => reindex(opts));
    return inFlight;
  }
  const pass = doReindex(opts).then(stampLastPass);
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
      ftsStale = false;
      lastFtsRebuildAt = 0;
      failedLoads.clear();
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

async function doReindex(opts?: { flushFts?: boolean }): Promise<ReindexResponse> {
  const start = Date.now();
  if (relinkRequested) {
    relinkRequested = false;
    relinkOwed = true;
  }
  const conn = await getConnection();
  const flushFts = opts?.flushFts === true;
  if (ftsStale === null) {
    const staleRows = await queryRows(conn, `SELECT value FROM meta WHERE key = 'fts_stale'`);
    ftsStale = staleRows.length > 0 && String(staleRows[0]?.value ?? '') === '1';
  }
  const pricing = loadPricing();
  const costExpr = buildCostExpr(pricing);
  let pricingSynced = false;
  const ensurePricingTable = async (): Promise<void> => {
    if (pricingSynced) return;
    await syncPricingTable(conn, pricing);
    pricingSynced = true;
  };

  // A failed discovery must preserve both indexed rows and cached transcripts.
  const local = localMachine();
  const mirror = scanMirror(local.id);
  const discoveredByPath = new Map<string, { file: MachineFile; connector: AgentConnector }>();
  const failedDiscovery = new Set<string>();
  const discoverMachine = (
    connector: AgentConnector,
    machineId: string,
    roots: () => SourceRoot[],
  ): void => {
    try {
      const files: MachineFile[] = [];
      for (const root of roots()) {
        for (const file of connector.discover(root)) files.push({ ...file, machineId });
      }
      for (const file of files) {
        if (machineId !== local.id && discoveredByPath.has(file.path)) continue;
        discoveredByPath.set(file.path, { file, connector });
      }
    } catch (err) {
      failedDiscovery.add(discoveryKey(connector.id, machineId));
      const where = machineId === local.id ? '' : ` (mirror machine ${machineId})`;
      console.warn(
        `claudescope: ${connector.id} discovery failed${where}; preserving its indexed sessions this pass:`,
        err,
      );
    }
  };
  for (const connector of connectors) {
    discoverMachine(connector, local.id, () => connector.roots());
    if (!connector.sync) continue;
    for (const machine of mirror.machines) {
      discoverMachine(connector, machine.id, () => mirrorRoots(connector, machine.id));
    }
  }
  const discovered = [...discoveredByPath.values()];

  const scannedMachines = new Set(mirror.machines.map((m) => m.id));
  const preserved = (connectorId: string | null, machineId: string | null): boolean => {
    if (machineId !== null && machineId !== local.id) {
      if (mirror.unreadable || mirror.failedMachines.has(machineId)) return true;
    }
    const owner = machineId !== null && scannedMachines.has(machineId) ? machineId : local.id;
    return connectorId !== null && failedDiscovery.has(discoveryKey(connectorId, owner));
  };

  const knownMachines = fileMachinesOf(conn);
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
  const multiMachine =
    discovered.some(({ file }) => file.machineId !== local.id) ||
    [...existing.values()].some((m) => m.machineId !== local.id);

  const liveByAgent = new Map<string, string[]>(connectors.map((c) => [c.id, []]));
  for (const { file, connector } of discovered) liveByAgent.get(connector.id)!.push(file.path);
  for (const [path, meta] of existing) {
    if (meta.connectorId !== null && preserved(meta.connectorId, meta.machineId)) {
      liveByAgent.get(meta.connectorId)?.push(path);
    }
  }
  const prunedCacheFiles = pruneNdjsonCaches(liveByAgent);
  if (prunedCacheFiles > 0) {
    console.warn(`claudescope: pruned ${prunedCacheFiles} stale normalize-cache file(s)`);
  }

  const machinesChanged = await refreshMachines(conn, local, mirror);
  if (machinesChanged) dataVersion += 1;
  const homesChanged = await refreshRemoteHomes(
    conn,
    mirror.machines,
    (id) => mirror.unreadable || mirror.failedMachines.has(id),
  );
  if (homesChanged || (await projectLinkInputsStale(conn, hasRemoteMachine()))) relinkOwed = true;

  const discoveredPaths = new Set(discovered.map((d) => d.file.path));

  const editSessions = new Set<string>();

  let removed = 0;
  for (const [path, meta] of existing) {
    if (!discoveredPaths.has(path) && !preserved(meta.connectorId, meta.machineId)) {
      const gone = await queryRows(
        conn,
        `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(path)}`,
      );
      for (const r of gone) editSessions.add(String(r.session_id ?? ''));
      await deleteFileRows(conn, path);
      const released = await releaseShadowedCopies(
        conn,
        gone.map((r) => String(r.session_id ?? '')),
      );
      for (const p of released) {
        const prev = existing.get(p);
        if (prev) prev.mtime = -1;
      }
      removed += 1;
    }
  }

  for (const [path, meta] of failedLoads) {
    if (!discoveredPaths.has(path) && !preserved(meta.connectorId, meta.machineId)) failedLoads.delete(path);
  }
  const changed = discovered.filter(({ file }) => {
    const knownFailure = failedLoads.get(file.path);
    if (
      knownFailure &&
      knownFailure.mtime === file.mtimeMs &&
      knownFailure.size === file.size &&
      Date.now() < knownFailure.retryAtMs
    ) {
      return false;
    }
    const prev = existing.get(file.path);
    return !(
      prev &&
      prev.mtime === file.mtimeMs &&
      prev.size === file.size &&
      prev.machineId === file.machineId
    );
  });

  if (changed.length > 0 || removed > 0) derivedDirty = true;

  let reindexed = 0;
  let failed = 0;
  if (changed.length > 0) progress = { processed: 0, total: changed.length };
  let lastPartialRebuild = start;
  try {
    for (const { file, connector } of changed) {
      try {
        await ensurePricingTable();
        const before = multiMachine && existing.has(file.path)
          ? (await queryRows(
              conn,
              `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(file.path)}`,
            )).map((r) => String(r.session_id ?? ''))
          : [];
        const handedOver = await loadFile(conn, connector, file, costExpr, local.id, multiMachine);
        for (const s of handedOver) editSessions.add(s);
        const after = (
          await queryRows(conn, `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(file.path)}`)
        ).map((r) => String(r.session_id ?? ''));
        if (before.length > 0) {
          const kept = new Set(after);
          const dropped = before.filter((s) => !kept.has(s));
          for (const s of dropped) editSessions.add(s);
          for (const p of await releaseShadowedCopies(conn, dropped)) {
            const prev = existing.get(p);
            if (prev) prev.mtime = -1;
          }
        }

        const sessionId = after[0] ?? null;
        if (sessionId) editSessions.add(sessionId);
        const cwdRows = await queryRows(
          conn,
          `SELECT cwd FROM events WHERE file_path = ${sqlString(file.path)} AND cwd IS NOT NULL LIMIT 1`,
        );
        const cwd = cwdRows.length > 0 ? String(cwdRows[0]?.cwd ?? '') : null;

        await conn.run(`
          INSERT OR REPLACE INTO files (path, mtime_ms, size_bytes, session_id, project_cwd, connector_id, indexed_at, machine_id)
          VALUES (${sqlString(file.path)}, ${file.mtimeMs}, ${file.size},
                  ${sessionId ? sqlString(sessionId) : 'NULL'},
                  ${cwd ? sqlString(cwd) : 'NULL'}, ${sqlString(connector.id)}, now(),
                  ${sqlString(file.machineId)})
        `);
        machineOfFile.set(file.path, file.machineId);
        reindexed += 1;
        failedLoads.delete(file.path);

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
        const delay = Math.min(FAILED_LOAD_BASE_DELAY_MS * 2 ** (attempts - 1), FAILED_LOAD_MAX_DELAY_MS);
        failedLoads.set(file.path, {
          mtime: file.mtimeMs,
          size: file.size,
          connectorId: connector.id,
          machineId: file.machineId,
          attempts,
          retryAtMs: Date.now() + delay,
        });
        console.warn(`claudescope: skipping unreadable transcript ${file.path}:`, err);
      } finally {
        if (progress) progress.processed += 1;
      }
    }

    if (reindexed === 0 && removed === 0 && failed === 0 && !derivedDirty) {
      if (relinkOwed) {
        await rebuildSessions(conn, local.id);
        relinkOwed = false;
        dataVersion += 1;
      }
      if (ftsStale) await refreshFts(conn);
      ready = true;
      return { reindexed, failed, durationMs: Date.now() - start };
    }

    for (const s of editSessions) pendingEditSessions.add(s);

    if (failNextFinalize) {
      failNextFinalize = false;
      throw new Error('injected finalize failure');
    }

    await electCanonicalUsage(conn);
    await refreshFileEdits(conn, pendingEditSessions);
    await electCanonicalEdits(conn);
    await rebuildSessions(conn, local.id);
    relinkOwed = false;
    if (flushFts || Date.now() - lastFtsRebuildAt >= FTS_REBUILD_MIN_INTERVAL_MS) {
      await refreshFts(conn);
    } else {
      await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES ('fts_stale', '1')`);
      ftsStale = true;
    }

    derivedDirty = false;
    pendingEditSessions.clear();

    ready = true;
    dataVersion += 1;
    return { reindexed, failed, durationMs: Date.now() - start };
  } finally {
    progress = null;
  }
}
