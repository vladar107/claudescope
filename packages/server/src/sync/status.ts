/**
 * The sync status that survives a restart: the last push and pull, the last
 * error per direction, and the approximate bucket size, in an owner-only
 * `<CLAUDESCOPE_HOME>/sync/status.json` stamped with the target hash. A status
 * written for another target, or a torn file, reads as empty. The `running`
 * flags live in memory only and are never written.
 *
 * Errors reach the status only as a code with a fixed message: a raw error
 * text can carry the endpoint or the access key id, so none is ever copied.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  SyncError,
  SyncErrorCode,
  SyncPullMachine,
  SyncPullStatus,
  SyncPushStatus,
  SyncStatus,
} from '@claudescope/shared';
import { isMachineId } from '../machine.js';
import { SYNC_STATE_DIR, writeJsonFile } from './config.js';
import type { PullResult } from './download.js';
import { readSyncState, readerFingerprint, syncedRoots } from './mirror-fs.js';
import { ClockSkewError, S3Error } from './s3.js';
import {
  ClonedStateDirError,
  ManifestMissingError,
  ManifestTooLargeError,
  ManifestUnreadableError,
  PreviousSharedFileError,
  type PushResult,
} from './upload.js';
import { loadUploadState } from './upload-state.js';

/** The part of {@link SyncStatus} kept on disk. */
export type PersistedSyncStatus = Omit<SyncStatus, 'running'>;

const STATUS_SCHEMA = 1;
export const STATUS_PATH = join(SYNC_STATE_DIR, 'status.json');

const MESSAGES: Record<SyncErrorCode, string> = {
  'cloned-state-dir':
    "This machine's manifest in the bucket was written by another install with the same machine id " +
    '(a copied ~/.claudescope?). Pushing is stopped so neither copy overwrites the other.',
  'manifest-missing':
    "This machine's manifest is gone from the bucket although it pushed there before (wrong bucket, " +
    'or the manifest was deleted). Pushing is stopped so the uploaded history is kept.',
  'manifest-unreadable':
    "This machine's manifest in the bucket could not be read: it does not open with the current " +
    'passphrase, is malformed, or was written by a newer Claudescope.',
  'manifest-too-large': 'The next manifest would exceed the size a reader accepts; nothing was uploaded.',
  'previous-shared-file':
    'The uploaded copy of a shared file could not be read back from the bucket; nothing was uploaded.',
  'clock-skew':
    "The storage server rejected the request because this machine's clock differs from the server's " +
    'by more than 15 minutes. Correct the system clock and retry.',
  s3: 'The storage server rejected a request.',
  network: 'The storage server could not be reached.',
  'not-configured': 'Sync is not fully configured.',
  'passphrase-needed': 'Enter the sync passphrase for this bucket.',
  unknown: 'Sync failed with an unexpected error; see the server log.',
};

const S3_CODE_RE = /^[A-Za-z0-9.]{1,64}$/;
const NETWORK_ERRNO = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
]);
/** How many `cause` links {@link isNetworkError} follows. */
const MAX_CAUSE_DEPTH = 5;

function syncError(code: SyncErrorCode, now: Date): SyncError {
  return { code, message: MESSAGES[code], at: now.toISOString() };
}

export function notConfiguredError(now: Date): SyncError {
  return syncError('not-configured', now);
}

export function passphraseNeededError(now: Date): SyncError {
  return syncError('passphrase-needed', now);
}

/**
 * A failed transport: undici's `fetch failed` TypeError, a timeout, or an
 * errno-style socket/DNS code, on the error or anywhere along its causes.
 */
function isNetworkError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && typeof cur === 'object' && cur !== null; depth++) {
    const e = cur as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    if (e.name === 'TimeoutError') return true;
    if (cur instanceof TypeError && e.message === 'fetch failed') return true;
    if (typeof e.code === 'string' && (NETWORK_ERRNO.has(e.code) || e.code.startsWith('UND_ERR_'))) return true;
    cur = e.cause;
  }
  return false;
}

/** Map a push or pull failure to a code with a fixed message; the error's own text is never used. */
export function toSyncError(err: unknown, now: Date): SyncError {
  if (err instanceof ClonedStateDirError) return syncError('cloned-state-dir', now);
  if (err instanceof ManifestMissingError) return syncError('manifest-missing', now);
  if (err instanceof ManifestUnreadableError) return syncError('manifest-unreadable', now);
  if (err instanceof ManifestTooLargeError) return syncError('manifest-too-large', now);
  if (err instanceof PreviousSharedFileError) return syncError('previous-shared-file', now);
  if (err instanceof ClockSkewError) return syncError('clock-skew', now);
  if (err instanceof S3Error) {
    // The client wraps every transport failure as status 0 / `NetworkError`.
    if (err.status === 0 || err.code === 'NetworkError') return syncError('network', now);
    const out = syncError('s3', now);
    if (S3_CODE_RE.test(err.code)) out.s3Code = err.code;
    if (isHttpStatus(err.status)) out.httpStatus = err.status;
    return out;
  }
  if (isNetworkError(err)) return syncError('network', now);
  return syncError('unknown', now);
}

export function pushSummary(result: PushResult, at: Date): SyncPushStatus {
  return {
    at: at.toISOString(),
    outcome: result.status,
    filesUploaded: result.filesUploaded,
    segmentsUploaded: result.segmentsUploaded,
    bytesUploaded: result.bytesUploaded,
    skippedFiles: result.skipped.length,
  };
}

export function pullSummary(result: PullResult, at: Date): SyncPullStatus {
  const summary: SyncPullStatus = {
    at: at.toISOString(),
    outcome: result.status,
    machines: [],
    bytesDownloaded: 0,
    filesWritten: 0,
    filesPruned: 0,
  };
  if (result.status === 'failed') return summary;
  for (const report of result.machines) {
    const machine: SyncPullMachine = { machineId: report.machineId, status: report.status };
    if (report.reason !== undefined) machine.reason = report.reason;
    summary.machines.push(machine);
    summary.bytesDownloaded += report.counts.bytesDownloaded;
    summary.filesWritten += report.counts.filesWritten;
    summary.filesPruned += report.counts.filesPruned;
  }
  return summary;
}

/**
 * Approximate stored bytes, with no S3 call: the plaintext segment sizes in
 * this machine's last manifest (push state) plus the file sizes each given
 * machine's mirror last applied. The caller passes only machines the last
 * pull reported from the current target (not `absent`).
 */
export async function bucketBytes(opts: {
  pushStatePath: string;
  mirrorDir: string;
  pulledMachineIds: Iterable<string>;
}): Promise<number> {
  let total = 0;
  for (const file of loadUploadState(opts.pushStatePath).manifest?.files ?? []) {
    for (const segment of file.segments) total += segment.size;
  }
  const fingerprint = readerFingerprint(syncedRoots());
  for (const id of new Set(opts.pulledMachineIds)) {
    if (!isMachineId(id)) continue;
    const state = await readSyncState(join(opts.mirrorDir, id), fingerprint);
    for (const file of Object.values(state.files)) total += file.size;
  }
  return total;
}

const emptyStatus = (): PersistedSyncStatus => ({ bucketBytes: 0 });

/**
 * The persisted status for `targetHash`. A missing, torn, or other-schema
 * file, one written for another target, or a `null` target reads as empty;
 * fields that fail validation are dropped one by one. Error messages are
 * rebuilt from their codes, so the file never supplies text.
 */
export function readStatus(targetHash: string | null): PersistedSyncStatus {
  if (targetHash === null) return emptyStatus();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
  } catch {
    return emptyStatus();
  }
  if (!isRecord(raw) || raw.schema !== STATUS_SCHEMA || raw.targetHash !== targetHash) return emptyStatus();
  const status = emptyStatus();
  if (isCount(raw.bucketBytes)) status.bucketBytes = raw.bucketBytes;
  const lastPush = parsePush(raw.lastPush);
  if (lastPush) status.lastPush = lastPush;
  const lastPull = parsePull(raw.lastPull);
  if (lastPull) status.lastPull = lastPull;
  const lastPushError = parseError(raw.lastPushError);
  if (lastPushError) status.lastPushError = lastPushError;
  const lastPullError = parseError(raw.lastPullError);
  if (lastPullError) status.lastPullError = lastPullError;
  return status;
}

/** Write the status owner-only, atomically. Only the persisted fields are written. */
export function writeStatus(targetHash: string, status: PersistedSyncStatus): void {
  const doc = {
    schema: STATUS_SCHEMA,
    targetHash,
    lastPush: status.lastPush,
    lastPull: status.lastPull,
    lastPushError: status.lastPushError,
    lastPullError: status.lastPullError,
    bucketBytes: status.bucketBytes,
  };
  writeJsonFile(STATUS_PATH, doc);
}

/**
 * Read, change, and write the status in one synchronous step, so a push and
 * a pull finishing together never drop each other's fields. Compute anything
 * async (such as {@link bucketBytes}) before calling.
 */
export function updateStatus(
  targetHash: string,
  change: (status: PersistedSyncStatus) => PersistedSyncStatus,
): PersistedSyncStatus {
  const next = change(readStatus(targetHash));
  writeStatus(targetHash, next);
  return next;
}

const PUSH_OUTCOMES = new Set<SyncPushStatus['outcome']>(['pushed', 'unchanged', 'skipped', 'failed']);
const PULL_OUTCOMES = new Set<SyncPullStatus['outcome']>(['done', 'failed']);
const MACHINE_STATUSES = new Set<SyncPullMachine['status']>(['updated', 'unchanged', 'skipped', 'absent']);
const ERROR_CODES = new Set(Object.keys(MESSAGES) as SyncErrorCode[]);
const SKIP_REASON_RE = /^[a-z][a-z-]{0,31}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isHttpStatus(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599;
}

function isTimestamp(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && !Number.isNaN(Date.parse(v));
}

function parsePush(v: unknown): SyncPushStatus | undefined {
  if (!isRecord(v)) return undefined;
  const { at, outcome, filesUploaded, segmentsUploaded, bytesUploaded, skippedFiles } = v;
  if (!isTimestamp(at) || !PUSH_OUTCOMES.has(outcome as SyncPushStatus['outcome'])) return undefined;
  if (!isCount(filesUploaded) || !isCount(segmentsUploaded) || !isCount(bytesUploaded) || !isCount(skippedFiles)) {
    return undefined;
  }
  return {
    at,
    outcome: outcome as SyncPushStatus['outcome'],
    filesUploaded,
    segmentsUploaded,
    bytesUploaded,
    skippedFiles,
  };
}

function parsePull(v: unknown): SyncPullStatus | undefined {
  if (!isRecord(v)) return undefined;
  const { at, outcome, machines, bytesDownloaded, filesWritten, filesPruned } = v;
  if (!isTimestamp(at) || !PULL_OUTCOMES.has(outcome as SyncPullStatus['outcome'])) return undefined;
  if (!Array.isArray(machines) || !isCount(bytesDownloaded) || !isCount(filesWritten) || !isCount(filesPruned)) {
    return undefined;
  }
  const parsed: SyncPullMachine[] = [];
  for (const m of machines) {
    if (!isRecord(m) || typeof m.machineId !== 'string' || !isMachineId(m.machineId)) continue;
    if (!MACHINE_STATUSES.has(m.status as SyncPullMachine['status'])) continue;
    const machine: SyncPullMachine = { machineId: m.machineId, status: m.status as SyncPullMachine['status'] };
    if (typeof m.reason === 'string' && SKIP_REASON_RE.test(m.reason)) machine.reason = m.reason;
    parsed.push(machine);
  }
  return {
    at,
    outcome: outcome as SyncPullStatus['outcome'],
    machines: parsed,
    bytesDownloaded,
    filesWritten,
    filesPruned,
  };
}

function parseError(v: unknown): SyncError | undefined {
  if (!isRecord(v) || !ERROR_CODES.has(v.code as SyncErrorCode) || !isTimestamp(v.at)) return undefined;
  const code = v.code as SyncErrorCode;
  const out: SyncError = { code, message: MESSAGES[code], at: v.at };
  if (code === 's3') {
    if (typeof v.s3Code === 'string' && S3_CODE_RE.test(v.s3Code)) out.s3Code = v.s3Code;
    if (isHttpStatus(v.httpStatus)) out.httpStatus = v.httpStatus;
  }
  return out;
}
