/**
 * Local, owner-only state of sync pushes: one file per (endpoint, bucket,
 * machine) under `<CLAUDESCOPE_HOME>/sync/`. It caches the last remote
 * manifest this machine read or wrote (plaintext, with its ETag, so a push
 * can fetch the manifest conditionally) and the segment GC map.
 *
 * The file is advisory. A missing or torn file loads as empty state, which
 * only weakens protection: without a cached manifest a 404 reads as a first
 * push instead of a deleted manifest, and without the GC map unreferenced
 * segments wait for the next orphan sweep. Nothing is ever deleted because
 * state was lost.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import { isSegmentId, parseManifest, type Manifest } from './format.js';
import type { GcState } from './upload-plan.js';

export interface UploadState {
  /** ETag of the remote manifest {@link manifest} was read from or written as. */
  etag?: string;
  /**
   * Fingerprint of the keys {@link manifest} was verified or sealed with. A
   * 304 proves only that the bucket still holds those bytes, not that the
   * current keys open them, so the ETag is sent only under these keys.
   */
  keyId?: string;
  /** The last remote manifest this machine verified or committed, as plaintext. */
  manifest?: Manifest;
  gc: GcState;
  /** When the last orphan sweep listed this machine's `seg/` prefix. */
  lastSweepAt?: number;
  /**
   * Set before the first segment PUT and cleared when the manifest commits;
   * while set, the next pass sweeps for orphans.
   */
  interrupted?: boolean;
  /**
   * The `seq` of a manifest PUT whose outcome this state has not recorded yet.
   * A remote manifest at this seq is this install's own commit, not a clone's.
   */
  pendingSeq?: number;
  /**
   * The plaintext of each filtered shared file as last uploaded, keyed by
   * `<agent>/<root>/<relPath>`. Valid only while its sha256 matches the
   * manifest entry; otherwise the push reads the copy back from the bucket.
   */
  sharedCache: Record<string, { sha256: string; content: string }>;
  /**
   * The highest `seq` this machine reached before a purge. Readers refuse a
   * manifest below the `seq` they applied, so the next push continues above it.
   */
  seqFloor?: number;
}

/** Owner-only dir of sync state: push state, keys, credentials, prefs, and status. */
export const SYNC_STATE_DIR = join(CLAUDESCOPE_HOME, 'sync');
/** A temp file of an atomic write of `<file>`: `<file>.<pid>.<8 hex>.tmp`. */
const TEMP_FILE_RE = /^(.+)\.(\d+)\.[0-9a-f]{8}\.tmp$/;

/**
 * Endpoints differing only by a path, trailing slash, or letter case name one
 * target: they share push state and keys.
 */
export function normalizeEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

/** The state file of pushes from `machineId` to `target`. */
export function uploadStatePath(target: { endpoint: string; bucket: string }, machineId: string): string {
  const id = createHash('sha256')
    .update(`${normalizeEndpoint(target.endpoint)}\n${target.bucket}\n${machineId}`)
    .digest('hex')
    .slice(0, 32);
  return join(SYNC_STATE_DIR, `push-${id}.json`);
}

const emptyState = (): UploadState => ({ gc: {}, sharedCache: {} });
const SHARED_KEY_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\/[^/].*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isNonNegative(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Read the state at `path`. A missing, unreadable, or unparseable file is
 * empty state; fields that fail validation are dropped one by one (a manifest
 * goes through the same strict parser as a downloaded one, and takes its ETag
 * with it).
 */
export function loadUploadState(path: string): UploadState {
  sweepTempFiles(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return emptyState();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return emptyState();
  const o = raw as Record<string, unknown>;
  const state = emptyState();

  if (typeof o.manifest === 'object' && o.manifest !== null) {
    const parsed = parseManifest(JSON.stringify(o.manifest));
    if (parsed.status === 'ok') {
      state.manifest = parsed.manifest;
      if (typeof o.etag === 'string' && o.etag !== '') state.etag = o.etag;
    }
  }
  if (typeof o.keyId === 'string' && SHA256_RE.test(o.keyId)) state.keyId = o.keyId;

  if (typeof o.gc === 'object' && o.gc !== null && !Array.isArray(o.gc)) {
    for (const [id, entry] of Object.entries(o.gc as Record<string, unknown>)) {
      if (!isSegmentId(id) || typeof entry !== 'object' || entry === null) continue;
      const { firstUnreferencedAt, sightings } = entry as Record<string, unknown>;
      if (!isNonNegative(firstUnreferencedAt) || !isNonNegative(sightings) || !Number.isInteger(sightings)) continue;
      state.gc[id] = { firstUnreferencedAt, sightings };
    }
  }

  if (typeof o.sharedCache === 'object' && o.sharedCache !== null && !Array.isArray(o.sharedCache)) {
    for (const [key, entry] of Object.entries(o.sharedCache as Record<string, unknown>)) {
      if (!SHARED_KEY_RE.test(key) || typeof entry !== 'object' || entry === null) continue;
      const { sha256, content } = entry as Record<string, unknown>;
      if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256) || typeof content !== 'string') continue;
      state.sharedCache[key] = { sha256, content };
    }
  }

  if (isNonNegative(o.lastSweepAt)) state.lastSweepAt = o.lastSweepAt;
  if (isNonNegative(o.pendingSeq) && Number.isSafeInteger(o.pendingSeq)) state.pendingSeq = o.pendingSeq;
  if (isNonNegative(o.seqFloor) && Number.isSafeInteger(o.seqFloor)) state.seqFloor = o.seqFloor;
  if (o.interrupted === true) state.interrupted = true;
  return state;
}

/**
 * Remove temp files an atomic write of `path` (`<path>.<pid>.<8 hex>.tmp`)
 * left behind when its process died mid-write. A temp file of a live process
 * other than this one is left alone unless `anyPid` is set.
 */
export function sweepTempFiles(path: string, opts: { anyPid?: boolean } = {}): void {
  const dir = dirname(path);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = TEMP_FILE_RE.exec(name);
    if (!m || m[1] !== basename(path)) continue;
    const pid = Number(m[2]);
    if (!opts.anyPid && pid !== process.pid && isAlive(pid)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      /* already gone, or not ours to remove */
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Write the state owner-only, through a temp file renamed into place.
 * `state` may be passed already serialized (`JSON.stringify(state)`).
 */
export function saveUploadState(path: string, state: UploadState | string): void {
  ensureStateDir();
  ensureStateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const serialized = typeof state === 'string' ? state : JSON.stringify(state);
    writeFileSync(tmp, `${serialized}\n`, { mode: STATE_FILE_MODE });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file may never have been created */
    }
    throw err;
  }
}
