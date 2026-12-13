/**
 * Sync scheduler: runs `pushOnce` and `pullAll` on their own intervals, and
 * owns Push now / Pull now, Purge my uploads, Forget machine, and Delete
 * downloaded data.
 *
 * - Push runs only on its timer or Push now, never per index pass. A tick
 *   that finds a run of its direction going is skipped, and Push now / Pull
 *   now during a run join it, so runs never queue back to back. A pull that
 *   was aborted (Forget, Delete, download turned off) is not joined: the
 *   next pull queues behind it.
 * - A purge switches every project off first. A push requested while it
 *   runs queues behind it in `pushOnce` with no projects, and with the push
 *   state reset it writes no manifest back into the bucket.
 * - Pull, forget, and delete share one serial mirror lock, so a mirror dir
 *   is never removed under a pull that writes into it. Removal renames the
 *   dir into `sync/trash/` first (the index never sees a half-deleted
 *   machine) and deletes it there; a rename that fails is retried by the
 *   next sweep.
 * - Each run snapshots its client, target, keys, and prefs once at its
 *   start, so a settings edit mid-run never mixes two buckets.
 * - Stop aborts every run through one controller each run's signal chains
 *   to. After stop, a run neither kicks a reindex pass nor writes status, and
 *   an aborted run is never recorded as an error. A run checks the stop
 *   signal it captured at its start, never the current one, so a fresh start
 *   does not revive a run from before the stop.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { SyncError, SyncStatus } from '@claudescope/shared';
import { MIRROR_DIR, ensureStateDir } from '../config.js';
import { isReindexInFlight, reindex } from '../data/index.js';
import { getIndexerStatus } from '../indexer-lifecycle.js';
import { isMachineId, localMachine } from '../machine.js';
import { MAX_TIMER_MS, resolveSetting, syncDownload, syncPullIntervalMs, syncPushIntervalMs } from '../settings.js';
import {
  SYNC_STATE_DIR,
  addForgotten,
  loadKeys,
  loadSyncPrefs,
  removeForgotten,
  saveProjects,
  syncClient,
  syncTarget,
  targetHash,
  type SyncPrefs,
  type SyncTarget,
} from './config.js';
import { pullAll } from './download.js';
import type { SyncKeys } from './envelope.js';
import type { S3Client } from './s3.js';
import {
  bucketBytes,
  notConfiguredError,
  passphraseNeededError,
  pullSummary,
  pushSummary,
  readStatus,
  toSyncError,
  updateStatus,
  type PersistedSyncStatus,
} from './status.js';
import { PurgeIncompleteError, PushCancelledError, pushOnce, purgeUploads, type PurgeResult } from './upload.js';
import { loadUploadState, uploadStatePath } from './upload-state.js';

/** Where mirror dirs are renamed before they are deleted. */
export const SYNC_TRASH_DIR = join(SYNC_STATE_DIR, 'trash');

type Log = FastifyBaseLogger | Console;

type Snapshot =
  | { kind: 'off' }
  | { kind: 'blocked'; target: SyncTarget; error: SyncError }
  | { kind: 'ready'; client: S3Client; target: SyncTarget; keys: SyncKeys; prefs: SyncPrefs };

export type ForgetResult =
  /** `done` settles once the mirror dir is gone and a reindex pass ran; it never rejects. */
  | { ok: true; done: Promise<void> }
  | { ok: false; error: 'invalid-id' | 'local-machine' };

export type PurgeOutcome =
  | { ok: true; result: PurgeResult }
  /** Sync can't reach the bucket yet; nothing was changed. */
  | { ok: false; error: 'not-configured' }
  /** Objects kept reappearing; running the purge again finishes it. */
  | { ok: false; error: 'incomplete' }
  | { ok: false; error: 'failed'; syncError: SyncError };

export type DeleteDownloadedResult =
  | { ok: true }
  /**
   * `download-on` / `download-forced-by-env`: the next pull would bring it
   * all back. `mirror-busy`: the mirror could not be moved aside (a file is
   * held open on Windows); nothing was removed.
   */
  | { ok: false; error: 'download-on' | 'download-forced-by-env' | 'mirror-busy' };

let log: Log = console;
let started = false;
let stopped = false;
let stopController = new AbortController();
let pushTimer: NodeJS.Timeout | null = null;
let pullTimer: NodeJS.Timeout | null = null;
let runningPush: Promise<void> | null = null;
let runningPull: Promise<void> | null = null;
let runningPurge: Promise<PurgeOutcome> | null = null;
/** The running (or lock-queued) pull's own controller: Forget aborts this one only. */
let pullController: AbortController | null = null;
let mirrorLock: Promise<unknown> = Promise.resolve();

function withMirrorLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = mirrorLock.then(fn, fn);
  mirrorLock = run.catch(() => {});
  return run;
}

function disarmTimers(): void {
  if (pushTimer) clearInterval(pushTimer);
  if (pullTimer) clearInterval(pullTimer);
  pushTimer = null;
  pullTimer = null;
}

function armTimer(intervalMs: number, tick: () => void): NodeJS.Timeout | null {
  const interval = Math.min(intervalMs, MAX_TIMER_MS);
  if (interval <= 0) return null;
  const timer = setInterval(tick, interval);
  timer.unref();
  return timer;
}

/**
 * (Re-)arm both timers from the CURRENT settings: 0 disables a timer, and
 * the pull timer runs only while download is on (turning it off aborts a
 * running pull). Re-arming is a no-op before
 * {@link startSyncScheduler} and after {@link stopSyncScheduler}.
 */
export function rearmSyncTimers(): void {
  if (!syncDownload()) pullController?.abort();
  disarmTimers();
  if (!started || stopped) return;
  pushTimer = armTimer(syncPushIntervalMs(), () => {
    // With download off no pull sweeps, so a failed trash move is retried here.
    if (!syncDownload()) void sweepIfNeeded(stopController.signal);
    if (!runningPush) void pushNow();
  });
  if (syncDownload()) {
    pullTimer = armTimer(syncPullIntervalMs(), () => {
      if (!livePull()) void pullNow();
    });
  }
}

/** Boot: sweep the trash and forgotten mirror dirs, then arm both timers. */
export function startSyncScheduler(logger: Log): void {
  log = logger;
  started = true;
  stopped = false;
  stopController = new AbortController();
  const stop = stopController.signal;
  void withMirrorLock(sweep)
    .then((moved) => (moved ? kickPass(stop) : undefined))
    .catch((err) => log.warn({ err }, 'sync: boot sweep failed'));
  rearmSyncTimers();
}

/** Shutdown: disarm the timers and abort every run; nothing is waited for. */
export function stopSyncScheduler(): void {
  stopped = true;
  disarmTimers();
  stopController.abort();
}

/** The persisted status of the current target, plus the in-memory `running` flags. */
export function getSyncStatus(): SyncStatus {
  const target = syncTarget();
  return {
    ...readStatus(target ? targetHash(target) : null),
    running: { push: runningPush !== null, pull: runningPull !== null, purge: runningPurge !== null },
  };
}

function snapshot(now: Date): Snapshot {
  const configured = syncTarget();
  if (!configured) return { kind: 'off' };
  const opened = syncClient();
  if (!opened) return { kind: 'blocked', target: configured, error: notConfiguredError(now) };
  const saved = loadKeys(opened.target);
  if (!saved) return { kind: 'blocked', target: opened.target, error: passphraseNeededError(now) };
  return { kind: 'ready', client: opened.client, target: opened.target, keys: saved.keys, prefs: loadSyncPrefs() };
}

function pushStatePath(target: SyncTarget): string {
  return uploadStatePath(target, localMachine().id);
}

function pulledMachineIds(status: PersistedSyncStatus): string[] {
  return (status.lastPull?.machines ?? []).filter((m) => m.status !== 'absent').map((m) => m.machineId);
}

/**
 * Apply `change` to the target's status with a fresh bucket size. The size
 * is computed before the synchronous read-change-write, so a push and a pull
 * finishing together never drop each other's fields.
 */
async function record(
  target: SyncTarget,
  stop: AbortSignal,
  change: (s: PersistedSyncStatus) => PersistedSyncStatus,
): Promise<void> {
  const hash = targetHash(target);
  // A run that outlived a target change must not replace the new target's status.
  const current = (): boolean => {
    const now = syncTarget();
    return !stop.aborted && now !== null && targetHash(now) === hash;
  };
  if (!current()) return;
  const bytes = await bucketBytes({
    pushStatePath: pushStatePath(target),
    mirrorDir: MIRROR_DIR,
    pulledMachineIds: pulledMachineIds(change(readStatus(hash))),
  });
  if (!current()) return;
  updateStatus(hash, (s) => ({ ...change(s), bucketBytes: bytes }));
}

function without(
  s: PersistedSyncStatus,
  key: 'lastPush' | 'lastPull' | 'lastPushError' | 'lastPullError',
): PersistedSyncStatus {
  const copy = { ...s };
  delete copy[key];
  return copy;
}

/**
 * Start a reindex pass after an in-flight one drains (like `requestPass`),
 * unless `stop` (the caller's run's) aborted or indexing is paused (resume
 * runs a pass). The stop is checked again after the drain: shutdown drains
 * that same pass and then closes DuckDB, so a pass started here would run
 * under the close. Never rejects.
 */
async function kickPass(stop: AbortSignal): Promise<void> {
  if (stop.aborted || getIndexerStatus().paused) return;
  try {
    if (isReindexInFlight()) await reindex().catch(() => {});
    if (stop.aborted || getIndexerStatus().paused) return;
    await reindex();
  } catch (err) {
    log.warn({ err }, 'sync: reindex after a mirror change failed');
  }
}

/**
 * Log a push or pull failure by its mapped code: an S3 error's text can carry
 * the endpoint or key id. Only an `unknown` error (never an S3 error) adds its
 * name, errno code, and stack, so it can be diagnosed.
 */
function logFailure(what: 'push' | 'pull' | 'purge', error: SyncError, err: unknown): void {
  const fields: Record<string, unknown> = { code: error.code };
  if (error.s3Code !== undefined) fields.s3Code = error.s3Code;
  if (error.httpStatus !== undefined) fields.httpStatus = error.httpStatus;
  if (error.code === 'unknown' && err instanceof Error) {
    fields.name = err.name;
    const errno = (err as NodeJS.ErrnoException).code;
    if (typeof errno === 'string') fields.errno = errno;
    fields.stack = err.stack;
  }
  log.warn(fields, `sync: ${what} failed`);
}

/**
 * Push now, or join the push already running. Settles when the push ends;
 * never rejects (the outcome lands in the status).
 */
export function pushNow(): Promise<void> {
  if (runningPush) return runningPush;
  if (stopped) return Promise.resolve();
  runningPush = runPush()
    .catch((err) => log.error({ err }, 'sync: push run failed'))
    .finally(() => {
      runningPush = null;
    });
  return runningPush;
}

async function runPush(): Promise<void> {
  // Only a stop aborts a push: Forget aborts the pull alone.
  const signal = stopController.signal;
  const snap = snapshot(new Date());
  if (snap.kind === 'off') return;
  if (snap.kind === 'blocked') {
    await record(snap.target, signal, (s) => ({ ...s, lastPushError: snap.error }));
    return;
  }
  const { client, target, keys, prefs } = snap;
  if (prefs.projects.length === 0 && loadUploadState(pushStatePath(target)).manifest === undefined) return;
  try {
    const result = await pushOnce({
      client,
      keys,
      target: { endpoint: target.endpoint, bucket: target.bucket },
      projects: prefs.projects,
      signal,
    });
    if (signal.aborted) return;
    const summary = pushSummary(result, new Date());
    await record(target, signal, (s) => ({ ...without(s, 'lastPushError'), lastPush: summary }));
  } catch (err) {
    // A purge started while this push waited: the tick is skipped, not failed.
    if (signal.aborted || err instanceof PushCancelledError) return;
    const error = toSyncError(err, new Date());
    logFailure('push', error, err);
    await record(target, signal, (s) => ({ ...s, lastPushError: error }));
  }
}

/**
 * Switch every project off, then delete everything this machine uploaded and
 * reset its push state (`purgeUploads`, which runs after a push in flight).
 * A call while a purge runs joins it. The projects stay off when the purge
 * fails; calling it again finishes the job. Never rejects.
 */
export function purgeNow(): Promise<PurgeOutcome> {
  if (runningPurge) return runningPurge;
  if (stopped) {
    return Promise.resolve({ ok: false, error: 'failed', syncError: toSyncError(stopController.signal.reason, new Date()) });
  }
  const snap = snapshot(new Date());
  if (snap.kind !== 'ready') return Promise.resolve({ ok: false, error: 'not-configured' });
  const stop = stopController.signal;
  // Synchronous up to purgeUploads, which queues itself at once: no push can snapshot the old projects in between.
  const run = (async (): Promise<PurgeOutcome> => {
    try {
      saveProjects([]);
      const result = await purgeUploads({
        client: snap.client,
        keys: snap.keys,
        target: { endpoint: snap.target.endpoint, bucket: snap.target.bucket },
        signal: stop,
      });
      await record(snap.target, stop, (s) => without(s, 'lastPushError')).catch((err) =>
        log.warn({ err }, 'sync: could not record the purge'),
      );
      return { ok: true, result };
    } catch (err) {
      if (err instanceof PurgeIncompleteError) return { ok: false, error: 'incomplete' };
      const syncError = toSyncError(err, new Date());
      // A stop cut it short: that is not a failure worth a stack in the log.
      if (!stop.aborted) logFailure('purge', syncError, err);
      return { ok: false, error: 'failed', syncError };
    }
  })();
  runningPurge = run.finally(() => {
    runningPurge = null;
  });
  return runningPurge;
}

/** Whether a purge is running: the projects must not change under it. */
export function isPurging(): boolean {
  return runningPurge !== null;
}

/** The running pull, unless it was aborted (an aborted pull records nothing, so it is not joined). */
function livePull(): Promise<void> | null {
  return runningPull && pullController && !pullController.signal.aborted ? runningPull : null;
}

/**
 * Pull now, or join the live pull already running; after an aborted one, a
 * fresh pull queues behind it. Does nothing while download is off. Settles
 * when the pull ends; never rejects.
 */
export function pullNow(): Promise<void> {
  const live = livePull();
  if (live) return live;
  if (stopped || !syncDownload()) return runningPull ?? Promise.resolve();
  const own = new AbortController();
  pullController = own;
  const stop = stopController.signal;
  const run: Promise<void> = withMirrorLock(() => runPull(stop, own))
    .catch((err) => log.error({ err }, 'sync: pull run failed'))
    .finally(() => {
      if (runningPull === run) runningPull = null;
      if (pullController === own) pullController = null;
    });
  runningPull = run;
  return run;
}

/** Runs under the mirror lock; `stop` is the stop signal when the pull was requested. */
async function runPull(stop: AbortSignal, own: AbortController): Promise<void> {
  const signal = AbortSignal.any([stop, own.signal]);
  if (signal.aborted || !syncDownload()) return;
  const swept = await sweep();
  const snap = snapshot(new Date());
  if (snap.kind !== 'ready') {
    if (swept) void kickPass(stop);
    if (snap.kind === 'blocked') await record(snap.target, stop, (s) => ({ ...s, lastPullError: snap.error }));
    return;
  }
  const { client, target, keys, prefs } = snap;
  const result = await pullAll({
    client,
    keys,
    localMachineId: localMachine().id,
    exclude: new Set(prefs.forgotten),
    signal,
  });
  if (signal.aborted) {
    if (swept) void kickPass(stop);
    return;
  }
  if (result.status === 'failed') {
    if (swept) void kickPass(stop);
    const error = toSyncError(result.cause ?? result.error, new Date());
    logFailure('pull', error, result.cause ?? result.error);
    await record(target, stop, (s) => ({ ...s, lastPullError: error }));
    return;
  }
  const summary = pullSummary(result, new Date());
  await record(target, stop, (s) => ({ ...without(s, 'lastPullError'), lastPull: summary }));
  const changed = result.machines.some((m) => m.status === 'updated' || m.counts.filesPruned > 0);
  if (swept || changed) void kickPass(stop);
}

/**
 * `mirror/<id>`, or null when the path would leave the mirror dir. Ids are
 * validated as UUIDs before they get here; the containment check is the
 * guard path-injection analysis recognises.
 */
function machineMirrorDir(id: string): string | null {
  const root = resolve(MIRROR_DIR);
  const dir = resolve(root, id);
  return dir.startsWith(root + sep) ? dir : null;
}

/** Rename `path` to a unique name in the trash. False when it is absent or the rename failed. */
async function moveToTrash(path: string): Promise<boolean> {
  ensureStateDir(SYNC_STATE_DIR);
  ensureStateDir(SYNC_TRASH_DIR);
  const dest = join(SYNC_TRASH_DIR, `${basename(path)}-${randomBytes(6).toString('hex')}`);
  try {
    await rename(path, dest);
    return true;
  } catch (err) {
    // EPERM/EBUSY on Windows while a pass holds a file open: the next sweep retries.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn({ err }, 'sync: could not move a mirror dir to the trash');
    return false;
  }
}

async function emptyTrash(): Promise<void> {
  let names: string[];
  try {
    names = await readdir(SYNC_TRASH_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      await rm(join(SYNC_TRASH_DIR, name), { recursive: true, force: true });
    } catch (err) {
      log.warn({ err }, 'sync: could not empty the trash');
    }
  }
}

/**
 * Move the mirror dir of every forgotten machine to the trash, then empty
 * it. Runs under the mirror lock; true when a mirror dir was moved (a pass
 * must prune its rows).
 */
async function sweep(): Promise<boolean> {
  let moved = false;
  for (const id of loadSyncPrefs().forgotten) {
    const dir = machineMirrorDir(id);
    if (dir && (await moveToTrash(dir))) moved = true;
  }
  await emptyTrash();
  return moved;
}

/** Whether a sweep has anything to do: a forgotten machine's mirror dir, or anything in the trash. */
function sweepNeeded(): boolean {
  if (
    loadSyncPrefs().forgotten.some((id) => {
      const dir = machineMirrorDir(id);
      return dir !== null && existsSync(dir);
    })
  ) {
    return true;
  }
  try {
    return readdirSync(SYNC_TRASH_DIR).length > 0;
  } catch {
    return false;
  }
}

/** Sweep under the mirror lock when there is something to sweep; kick a pass if a dir moved. Never rejects. */
async function sweepIfNeeded(stop: AbortSignal): Promise<void> {
  if (stop.aborted || !sweepNeeded()) return;
  try {
    if (await withMirrorLock(sweep)) await kickPass(stop);
  } catch (err) {
    log.warn({ err }, 'sync: sweep failed');
  }
}

/**
 * Forget another machine: persist the id (it is never pulled again until
 * unforgotten), abort the running pull (never a push), and return at once.
 * Under the mirror lock its mirror dir goes to the trash and is removed; a
 * reindex pass then prunes its rows.
 */
export function forgetMachine(id: string): ForgetResult {
  if (!isMachineId(id)) return { ok: false, error: 'invalid-id' };
  if (id === localMachine().id) return { ok: false, error: 'local-machine' };
  const dir = machineMirrorDir(id);
  if (dir === null) return { ok: false, error: 'invalid-id' };
  addForgotten(id);
  pullController?.abort();
  const stop = stopController.signal;
  const done = withMirrorLock(async () => {
    await moveToTrash(dir);
    await emptyTrash();
  })
    .then(async () => {
      if (!existsSync(dir)) return kickPass(stop);
      // The move failed (Windows EPERM/EBUSY while a pass holds a file open):
      // retry once the in-flight pass is done; later sweeps retry after that.
      if (isReindexInFlight()) await reindex().catch(() => {});
      await sweepIfNeeded(stop);
    })
    .catch((err) => log.warn({ err }, 'sync: forget failed'));
  return { ok: true, done };
}

/** Remove a machine from the forgotten list; the next pull fetches it again. */
export function unforgetMachine(id: string): void {
  removeForgotten(id);
}

function downloadOnError(): 'download-on' | 'download-forced-by-env' {
  return resolveSetting('syncDownload').source === 'env' ? 'download-forced-by-env' : 'download-on';
}

/**
 * Remove every downloaded machine (`mirror/`). Refused while download is on,
 * since the next pull would bring it all back; checked again under the
 * mirror lock. A running pull is aborted rather than waited for. Settles once
 * the mirror is gone; the reindex pass that prunes its rows runs after.
 */
export async function deleteDownloadedData(): Promise<DeleteDownloadedResult> {
  if (syncDownload()) return { ok: false, error: downloadOnError() };
  pullController?.abort();
  const stop = stopController.signal;
  return withMirrorLock(async (): Promise<DeleteDownloadedResult> => {
    if (syncDownload()) return { ok: false, error: downloadOnError() };
    const moved = await moveToTrash(MIRROR_DIR);
    if (!moved && (await mirrorExists())) return { ok: false, error: 'mirror-busy' };
    await emptyTrash();
    const target = syncTarget();
    if (target) await record(target, stop, (s) => without(s, 'lastPull'));
    void kickPass(stop);
    return { ok: true };
  });
}

async function mirrorExists(): Promise<boolean> {
  try {
    await readdir(MIRROR_DIR);
    return true;
  } catch {
    return false;
  }
}

/** Test seam: disarm, forget every run and flag, and drop the logger. */
export function resetSyncSchedulerForTests(): void {
  disarmTimers();
  started = false;
  stopped = false;
  stopController = new AbortController();
  runningPush = null;
  runningPull = null;
  runningPurge = null;
  pullController = null;
  mirrorLock = Promise.resolve();
  log = console;
}
