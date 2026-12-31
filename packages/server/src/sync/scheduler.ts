import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { SyncError, SyncStatus } from '@claudescope/shared';
import { ensureStateDir } from '../config.js';
import { isIndexReady, isReindexInFlight, reindex } from '../data/indexing/index.js';
import { getIndexerStatus } from '../indexer-lifecycle.js';
import { isMachineId, localMachine } from '../machine.js';
import { mirrorDirOf } from '../mirror-dirs.js';
import {
  MAX_TIMER_MS,
  syncCompress,
  syncPullIntervalMs,
  syncPushIntervalMs,
} from '../settings.js';
import {
  SYNC_STATE_DIR,
  loadKeys,
  removeKeys,
  saveSecretAccessKey,
  syncClient,
  syncTarget,
  targetHash,
  type SyncTarget,
} from './config.js';
import { pullAll } from './download.js';
import type { SyncKeys } from './envelope.js';
import type { Manifest } from './format.js';
import type { S3Client } from './s3.js';
import {
  notConfiguredError,
  passphraseNeededError,
  pullSummary,
  pushSummary,
  readStatus,
  removeStatus,
  storageFacts,
  toSyncError,
  updateStatus,
  type PersistedSyncStatus,
} from './status.js';
import {
  DEFAULT_STORAGE,
  addForgotten,
  dropKept,
  dropStorage,
  envFieldsOf,
  keepMirror,
  keptMirrors,
  loadSyncPrefs,
  projectStorages,
  removeForgotten,
  sameBucket,
  saveProjects,
  syncStorage,
  syncStorages,
  type SyncPrefs,
} from './storages.js';
import { PurgeIncompleteError, PushCancelledError, pushOnce, purgeUploads, type PurgeResult } from './upload.js';
import type { MoveSource, PushOptions, ReleasedProjects } from './upload-pass.js';
import { loadUploadState, uploadStatePath } from './upload-state.js';

export const SYNC_TRASH_DIR = join(SYNC_STATE_DIR, 'trash');

type Log = FastifyBaseLogger | Console;

type Snapshot =
  | { kind: 'off' }
  | { kind: 'blocked'; target: SyncTarget; error: SyncError }
  | { kind: 'ready'; client: S3Client; target: SyncTarget; keys: SyncKeys; prefs: SyncPrefs };

export type ForgetResult =
  | { ok: true; done: Promise<void> }
  | { ok: false; error: 'invalid-id' | 'local-machine' };

export type PurgeOutcome =
  | { ok: true; result: PurgeResult }
  | { ok: false; error: 'not-configured' }
  | { ok: false; error: 'incomplete' }
  | { ok: false; error: 'failed'; syncError: SyncError };

export type DeleteDownloadedResult =
  | { ok: true }
  | { ok: false; error: 'download-on' | 'download-forced-by-env' | 'mirror-busy' };

export type RemoveStorageResult =
  | { ok: true }
  | { ok: false; error: 'unknown-storage' | 'storage-from-env' | 'purge-running' | 'mirror-busy' };

/** What runs for one storage. Storages never wait for each other. */
interface Runs {
  push: Promise<void> | null;
  pull: Promise<void> | null;
  purge: Promise<PurgeOutcome> | null;
  pullController: AbortController | null;
  /** Aborted when the storage is removed. */
  removal: AbortController;
  mirrorLock: Promise<unknown>;
  /** The target whose manifest the last push of this process read or wrote. */
  verified: string | null;
  /** The running push may be deleting projects that moved away. */
  releasing: boolean;
}

let log: Log = console;
let started = false;
let stopped = false;
let stopController = new AbortController();
let pushTimer: NodeJS.Timeout | null = null;
let pullTimer: NodeJS.Timeout | null = null;
const runs = new Map<string, Runs>();
const followUps = new Set<Promise<void>>();

function runsOf(id: string): Runs {
  let own = runs.get(id);
  if (!own) {
    own = {
      push: null,
      pull: null,
      purge: null,
      pullController: null,
      removal: new AbortController(),
      mirrorLock: Promise.resolve(),
      verified: null,
      releasing: false,
    };
    runs.set(id, own);
  }
  return own;
}

const downloads = (id: string): boolean => syncStorage(id)?.download === true;

function withMirrorLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const own = runsOf(id);
  const run = own.mirrorLock.then(fn, fn);
  own.mirrorLock = run.catch(() => {});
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

/** With the default one even when it is not set up, as its mirror and the trash can still hold something. */
const sweptStorages = (): Set<string> => new Set([DEFAULT_STORAGE, ...syncStorages().map((s) => s.id)]);

export function rearmSyncTimers(): void {
  for (const [id, own] of runs) if (!downloads(id)) own.pullController?.abort();
  disarmTimers();
  if (!started || stopped) return;
  pushTimer = armTimer(syncPushIntervalMs(), () => {
    for (const id of sweptStorages()) if (!downloads(id)) void sweepIfNeeded(id, stopController.signal);
    for (const { id } of syncStorages()) if (!runsOf(id).push) void pushStorage(id);
  });
  pullTimer = armTimer(syncPullIntervalMs(), () => {
    for (const { id, download } of syncStorages()) if (download && !livePull(id)) void pullStorage(id);
  });
}

export function startSyncScheduler(logger: Log): void {
  log = logger;
  started = true;
  stopped = false;
  stopController = new AbortController();
  const stop = stopController.signal;
  for (const id of sweptStorages()) {
    void withMirrorLock(id, () => sweep(id))
      .then((moved) => (moved ? kickPass(stop) : undefined))
      .catch((err) => log.warn({ err }, 'sync: boot sweep failed'));
  }
  rearmSyncTimers();
}

export function stopSyncScheduler(): void {
  stopped = true;
  disarmTimers();
  stopController.abort();
}

export function getSyncStatus(id: string = DEFAULT_STORAGE): SyncStatus {
  const target = syncTarget(id);
  const own = runs.get(id);
  return {
    ...readStatus(target ? targetHash(target) : null),
    running: { push: !!own?.push, pull: !!own?.pull, purge: !!own?.purge },
  };
}

function snapshot(id: string, now: Date): Snapshot {
  const configured = syncTarget(id);
  if (!configured) return { kind: 'off' };
  const opened = syncClient(id);
  if (!opened) return { kind: 'blocked', target: configured, error: notConfiguredError(now) };
  const saved = loadKeys(opened.target);
  if (!saved) return { kind: 'blocked', target: opened.target, error: passphraseNeededError(now) };
  return { kind: 'ready', client: opened.client, target: opened.target, keys: saved.keys, prefs: loadSyncPrefs(id) };
}

function pushStatePath(target: SyncTarget): string {
  return uploadStatePath(target, localMachine().id);
}

function pulledMachineIds(status: PersistedSyncStatus): string[] {
  return (status.lastPull?.machines ?? []).filter((m) => m.status !== 'absent').map((m) => m.machineId);
}

async function record(
  id: string,
  target: SyncTarget,
  stop: AbortSignal,
  change: (s: PersistedSyncStatus) => PersistedSyncStatus,
): Promise<void> {
  const hash = targetHash(target);
  // A run can finish after the user switches buckets.
  const current = (): boolean => {
    const now = syncTarget(id);
    return !stop.aborted && now !== null && targetHash(now) === hash;
  };
  if (!current()) return;
  const facts = await storageFacts({
    pushStatePath: pushStatePath(target),
    mirrorDir: mirrorDirOf(id),
    pulledMachineIds: pulledMachineIds(change(readStatus(hash))),
  });
  if (!current()) return;
  updateStatus(hash, (s) => ({ ...change(s), ...facts }));
}

function without(
  s: PersistedSyncStatus,
  key: 'lastPush' | 'lastPull' | 'lastPushError' | 'lastPullError',
): PersistedSyncStatus {
  const copy = { ...s };
  delete copy[key];
  return copy;
}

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

// S3 error messages may contain credentials.
function logFailure(what: 'push' | 'pull' | 'purge' | 'move', error: SyncError, err: unknown): void {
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

/** Pushes to every storage. */
export async function pushNow(): Promise<void> {
  await Promise.all(syncStorages().map((s) => pushStorage(s.id)));
  await Promise.all(followUps);
}

export function pushStorage(id: string): Promise<void> {
  const own = runsOf(id);
  if (own.push) return own.push;
  if (stopped) return Promise.resolve();
  own.push = runPush(id)
    .then((pushed) => {
      if (!pushed) return;
      const followUp: Promise<void> = finishMoves(id)
        .catch((err) => log.error({ err }, 'sync: could not finish a move'))
        .finally(() => followUps.delete(followUp));
      followUps.add(followUp);
    })
    .catch((err) => log.error({ err }, 'sync: push run failed'))
    .finally(() => {
      own.push = null;
    });
  return own.push;
}

/** The storages that a project leaves for this one can delete it now, instead of at their next push. */
async function finishMoves(to: string): Promise<void> {
  const assigned = projectStorages();
  for (const { id } of syncStorages()) {
    if (id === to || !getSyncStatus(id).uploaded.some((cwd) => assigned.get(cwd) === to)) continue;
    const own = runsOf(id);
    await own.push;
    if (stopped || own.push || !syncStorage(id)) continue;
    // Not through pushStorage, whose own follow-up could answer this one without end.
    own.push = runPush(id)
      .then(() => {})
      .catch((err) => log.error({ err }, 'sync: push run failed'))
      .finally(() => {
        own.push = null;
      });
    await own.push;
  }
}

/** What a push needs from the other storages to take over projects from them and to give up its own. */
function moveOptions(id: string): Pick<PushOptions, 'receive' | 'release'> {
  const others = syncStorages().filter((s) => s.id !== id);
  // A half-read index does not know the project of every file.
  if (others.length === 0 || !isIndexReady()) return {};
  const receive: MoveSource[] = [];
  for (const other of others) {
    const from = syncClient(other.id);
    const keys = from && loadKeys(from.target)?.keys;
    if (from && keys) receive.push({ client: from.client, keys, statePath: pushStatePath(from.target) });
  }
  return { receive, release: () => releasedProjects(id) };
}

function releasedProjects(id: string): ReleasedProjects {
  runsOf(id).releasing = true;
  const reached = new Map<string, Manifest | undefined>();
  for (const { id: other } of syncStorages()) {
    const target = syncTarget(other);
    const { verified, releasing } = runsOf(other);
    // Two storages that empty at the same time could each count on the other's copy.
    if (!target || releasing || verified !== targetHash(target)) continue;
    const state = loadUploadState(pushStatePath(target));
    if (state.pendingSeq === undefined) reached.set(other, state.manifest);
  }
  return new Map(
    [...projectStorages()]
      .filter(([, storage]) => storage !== id)
      .map(([cwd, storage]) => [cwd, { storage, reached: reached.has(storage), manifest: reached.get(storage) }]),
  );
}

/** Resolves to true when the storage took the push. */
async function runPush(id: string): Promise<boolean> {
  const stop = stopController.signal;
  const own = runsOf(id);
  const signal = AbortSignal.any([stop, own.removal.signal]);
  const snap = snapshot(id, new Date());
  if (snap.kind === 'off') return false;
  if (snap.kind === 'blocked') {
    await record(id, snap.target, signal, (s) => ({ ...s, lastPushError: snap.error }));
    return false;
  }
  const { client, target, keys, prefs } = snap;
  const nothingToPush = prefs.projects.length === 0 && loadUploadState(pushStatePath(target)).manifest === undefined;
  // Only an answer from the storage shows that an earlier error is over.
  if (nothingToPush && readStatus(targetHash(target)).lastPushError === undefined) return false;
  try {
    const result = await pushOnce({
      client,
      keys,
      target: { endpoint: target.endpoint, bucket: target.bucket },
      projects: prefs.projects,
      compress: syncCompress(),
      signal,
      ...moveOptions(id),
    });
    if (signal.aborted) return false;
    own.verified = targetHash(target);
    if (result.sourceError !== undefined) {
      logFailure('move', toSyncError(result.sourceError, new Date()), result.sourceError);
    }
    const summary = pushSummary(result, new Date());
    await record(id, target, signal, (s) => ({
      ...without(s, 'lastPushError'),
      lastPush: summary,
      leaving: result.leaving,
    }));
    return true;
  } catch (err) {
    own.verified = null;
    if (signal.aborted || err instanceof PushCancelledError) return false;
    const error = toSyncError(err, new Date());
    logFailure('push', error, err);
    await record(id, target, signal, (s) => ({ ...s, lastPushError: error }));
    return false;
  } finally {
    own.releasing = false;
  }
}

export function purgeNow(id: string = DEFAULT_STORAGE): Promise<PurgeOutcome> {
  const own = runsOf(id);
  if (own.purge) return own.purge;
  if (stopped) {
    return Promise.resolve({ ok: false, error: 'failed', syncError: toSyncError(stopController.signal.reason, new Date()) });
  }
  const snap = snapshot(id, new Date());
  if (snap.kind !== 'ready') return Promise.resolve({ ok: false, error: 'not-configured' });
  const stop = stopController.signal;
  own.verified = null;
  const run = (async (): Promise<PurgeOutcome> => {
    try {
      saveProjects([], id);
      const result = await purgeUploads({
        client: snap.client,
        keys: snap.keys,
        target: { endpoint: snap.target.endpoint, bucket: snap.target.bucket },
        signal: stop,
      });
      own.verified = null;
      await record(id, snap.target, stop, (s) => ({ ...without(s, 'lastPushError'), leaving: [] })).catch((err) =>
        log.warn({ err }, 'sync: could not record the purge'),
      );
      return { ok: true, result };
    } catch (err) {
      if (err instanceof PurgeIncompleteError) return { ok: false, error: 'incomplete' };
      const syncError = toSyncError(err, new Date());
      if (!stop.aborted) logFailure('purge', syncError, err);
      return { ok: false, error: 'failed', syncError };
    }
  })();
  own.purge = run.finally(() => {
    own.purge = null;
  });
  return own.purge;
}

export function isPurging(id: string = DEFAULT_STORAGE): boolean {
  return runs.get(id)?.purge != null;
}

function livePull(id: string): Promise<void> | null {
  const { pull, pullController } = runsOf(id);
  return pull && pullController && !pullController.signal.aborted ? pull : null;
}

/** Pulls from every storage with download on. */
export async function pullNow(): Promise<void> {
  await Promise.all(syncStorages().map((s) => pullStorage(s.id)));
}

export function pullStorage(id: string): Promise<void> {
  const live = livePull(id);
  if (live) return live;
  const own = runsOf(id);
  if (stopped || !downloads(id)) return own.pull ?? Promise.resolve();
  const controller = new AbortController();
  own.pullController = controller;
  const stop = stopController.signal;
  const run: Promise<void> = withMirrorLock(id, () => runPull(id, stop, controller))
    .catch((err) => log.error({ err }, 'sync: pull run failed'))
    .finally(() => {
      if (own.pull === run) own.pull = null;
      if (own.pullController === controller) own.pullController = null;
    });
  own.pull = run;
  return run;
}

async function runPull(id: string, stop: AbortSignal, own: AbortController): Promise<void> {
  const signal = AbortSignal.any([stop, own.signal]);
  if (signal.aborted || !downloads(id)) return;
  const swept = await sweep(id);
  const snap = snapshot(id, new Date());
  if (snap.kind !== 'ready') {
    if (swept) void kickPass(stop);
    if (snap.kind === 'blocked') await record(id, snap.target, stop, (s) => ({ ...s, lastPullError: snap.error }));
    return;
  }
  const { client, target, keys, prefs } = snap;
  const result = await pullAll({
    client,
    keys,
    localMachineId: localMachine().id,
    exclude: new Set(prefs.forgotten),
    mirrorDir: mirrorDirOf(id),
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
    await record(id, target, stop, (s) => ({ ...s, lastPullError: error }));
    return;
  }
  const summary = pullSummary(result, new Date());
  await record(id, target, stop, (s) => ({ ...without(s, 'lastPullError'), lastPull: summary }));
  const changed = result.machines.some((m) => m.status === 'updated' || m.counts.filesPruned > 0);
  if (swept || changed) void kickPass(stop);
}

function machineMirrorDir(id: string, machineId: string): string | null {
  const root = resolve(mirrorDirOf(id));
  const dir = resolve(root, machineId);
  return dir.startsWith(root + sep) ? dir : null;
}

async function moveToTrash(path: string): Promise<boolean> {
  ensureStateDir(SYNC_STATE_DIR);
  ensureStateDir(SYNC_TRASH_DIR);
  const dest = join(SYNC_TRASH_DIR, `${basename(path)}-${randomBytes(6).toString('hex')}`);
  try {
    await rename(path, dest);
    return true;
  } catch (err) {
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

async function sweep(id: string): Promise<boolean> {
  let moved = false;
  for (const machineId of loadSyncPrefs(id).forgotten) {
    const dir = machineMirrorDir(id, machineId);
    if (dir && (await moveToTrash(dir))) moved = true;
  }
  await emptyTrash();
  return moved;
}

function sweepNeeded(id: string): boolean {
  if (
    loadSyncPrefs(id).forgotten.some((machineId) => {
      const dir = machineMirrorDir(id, machineId);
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

async function sweepIfNeeded(id: string, stop: AbortSignal): Promise<void> {
  if (stop.aborted || !sweepNeeded(id)) return;
  try {
    if (await withMirrorLock(id, () => sweep(id))) await kickPass(stop);
  } catch (err) {
    log.warn({ err }, 'sync: sweep failed');
  }
}

export function forgetMachine(machineId: string, id: string = DEFAULT_STORAGE): ForgetResult {
  if (!isMachineId(machineId)) return { ok: false, error: 'invalid-id' };
  if (machineId === localMachine().id) return { ok: false, error: 'local-machine' };
  const dir = machineMirrorDir(id, machineId);
  if (dir === null) return { ok: false, error: 'invalid-id' };
  addForgotten(machineId, id);
  runsOf(id).pullController?.abort();
  const stop = stopController.signal;
  const done = withMirrorLock(id, async () => {
    await moveToTrash(dir);
    await emptyTrash();
  })
    .then(async () => {
      if (!existsSync(dir)) return kickPass(stop);
      if (isReindexInFlight()) await reindex().catch(() => {});
      await sweepIfNeeded(id, stop);
    })
    .catch((err) => log.warn({ err }, 'sync: forget failed'));
  return { ok: true, done };
}

export function unforgetMachine(machineId: string, id: string = DEFAULT_STORAGE): void {
  removeForgotten(machineId, id);
}

/** Null when the download is off, as for a storage that is removed. */
function downloadOnError(id: string): 'download-on' | 'download-forced-by-env' | null {
  if (!downloads(id)) return null;
  return envFieldsOf(id).includes('download') ? 'download-forced-by-env' : 'download-on';
}

/** Also for a removed storage whose downloads were kept. */
export async function deleteDownloadedData(id: string = DEFAULT_STORAGE): Promise<DeleteDownloadedResult> {
  const on = downloadOnError(id);
  if (on) return { ok: false, error: on };
  runsOf(id).pullController?.abort();
  const stop = stopController.signal;
  return withMirrorLock(id, async (): Promise<DeleteDownloadedResult> => {
    const turnedOn = downloadOnError(id);
    if (turnedOn) return { ok: false, error: turnedOn };
    const dir = mirrorDirOf(id);
    const moved = await moveToTrash(dir);
    if (!moved && (await isDir(dir))) return { ok: false, error: 'mirror-busy' };
    await emptyTrash();
    dropKept(id);
    const target = syncTarget(id);
    if (target) await record(id, target, stop, (s) => without(s, 'lastPull'));
    void kickPass(stop);
    return { ok: true };
  });
}

/** What this machine uploaded stays in the storage. */
export async function removeStorage(id: string, opts: { deleteDownloaded: boolean }): Promise<RemoveStorageResult> {
  const storage = syncStorage(id);
  if (!storage) return { ok: false, error: 'unknown-storage' };
  if (envFieldsOf(id).some((f) => f !== 'download')) return { ok: false, error: 'storage-from-env' };
  if (isPurging(id)) return { ok: false, error: 'purge-running' };
  const own = runsOf(id);
  const target = syncTarget(id);
  dropStorage(storage);
  own.pullController?.abort();
  own.removal.abort();
  runs.delete(id);
  runsOf(id).mirrorLock = own.mirrorLock;
  // Not after the runs end, which takes minutes when the server does not answer.
  saveSecretAccessKey(null, id);
  // Another storage can name the same bucket when a variable changed after it was saved.
  if (target && !syncStorages().some((s) => sameBucket(s, target))) {
    removeKeys(target);
    removeStatus(targetHash(target));
  }
  // A pull that still runs can create the mirror after the first look.
  const kept = own.mirrorLock.then(() => keepMirror(storage)).catch((err) => log.warn({ err }, 'sync: remove failed'));
  if (!opts.deleteDownloaded) return { ok: true };
  await kept;
  const deleted = await deleteDownloadedData(id);
  return deleted.ok || deleted.error !== 'mirror-busy' ? { ok: true } : { ok: false, error: 'mirror-busy' };
}

export function isKept(id: string): boolean {
  return keptMirrors().some((k) => k.id === id);
}

async function isDir(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}

export function resetSyncSchedulerForTests(): void {
  disarmTimers();
  started = false;
  stopped = false;
  stopController = new AbortController();
  runs.clear();
  log = console;
}
