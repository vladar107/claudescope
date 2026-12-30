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
import { SYNC_STATE_DIR } from './config.js';
import type { PullResult } from './download.js';
import { readSyncState, readerFingerprint, syncedRoots } from './mirror-fs.js';
import { ClockSkewError, S3Error } from './s3.js';
import { removeFile, writeJsonFile } from './state-files.js';
import {
  ClonedStateDirError,
  ManifestMissingError,
  ManifestTooLargeError,
  ManifestUnreadableError,
  PreviousSharedFileError,
  type PushResult,
} from './upload.js';
import { loadUploadState } from './upload-state.js';

export type PersistedSyncStatus = Omit<SyncStatus, 'running'>;

const STATUS_SCHEMA = 1;
/** Versions with one storage kept one status. It is read until the storage has a file of its own. */
export const LEGACY_STATUS_PATH = join(SYNC_STATE_DIR, 'status.json');

export function statusPath(targetHash: string): string {
  return join(SYNC_STATE_DIR, `status-${targetHash}.json`);
}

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
  certificate:
    "The storage server's certificate is not trusted. If a private certificate authority signed it, " +
    'set the certificate file of this storage.',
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
const CERTIFICATE_CODE_RE = /^(?:CERT_|ERR_TLS_CERT_|UNABLE_TO_(?:VERIFY|GET_ISSUER)_|SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED_CERT)/;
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

type ErrorLink = { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };

function anyCause(err: unknown, test: (e: ErrorLink) => boolean): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && typeof cur === 'object' && cur !== null; depth++) {
    if (test(cur as ErrorLink)) return true;
    cur = (cur as ErrorLink).cause;
  }
  return false;
}

function isNetworkError(err: unknown): boolean {
  return anyCause(err, (e) => {
    if (e.name === 'TimeoutError') return true;
    if (e instanceof TypeError && e.message === 'fetch failed') return true;
    return typeof e.code === 'string' && (NETWORK_ERRNO.has(e.code) || e.code.startsWith('UND_ERR_'));
  });
}

function isCertificateError(err: unknown): boolean {
  return anyCause(err, (e) => typeof e.code === 'string' && CERTIFICATE_CODE_RE.test(e.code));
}

export function toSyncError(err: unknown, now: Date): SyncError {
  if (err instanceof ClonedStateDirError) return syncError('cloned-state-dir', now);
  if (err instanceof ManifestMissingError) return syncError('manifest-missing', now);
  if (err instanceof ManifestUnreadableError) return syncError('manifest-unreadable', now);
  if (err instanceof ManifestTooLargeError) return syncError('manifest-too-large', now);
  if (err instanceof PreviousSharedFileError) return syncError('previous-shared-file', now);
  if (err instanceof ClockSkewError) return syncError('clock-skew', now);
  if (isCertificateError(err)) return syncError('certificate', now);
  if (err instanceof S3Error) {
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

export async function storageFacts(opts: {
  pushStatePath: string;
  mirrorDir: string;
  pulledMachineIds: Iterable<string>;
}): Promise<Pick<PersistedSyncStatus, 'bucketBytes' | 'uploaded' | 'moved'>> {
  let total = 0;
  const { manifest, moved } = loadUploadState(opts.pushStatePath);
  for (const file of manifest?.files ?? []) {
    for (const segment of file.segments) total += segment.size;
  }
  const fingerprint = readerFingerprint(syncedRoots());
  for (const id of new Set(opts.pulledMachineIds)) {
    if (!isMachineId(id)) continue;
    const state = await readSyncState(join(opts.mirrorDir, id), fingerprint);
    for (const file of Object.values(state.files)) total += file.size;
  }
  const uploaded = manifest?.projects.map((p) => p.cwd) ?? [];
  return {
    bucketBytes: total,
    uploaded,
    moved: Object.entries(moved)
      .filter(([cwd]) => !uploaded.includes(cwd))
      .map(([cwd, m]) => ({
        cwd,
        ...(m.at === undefined ? {} : { at: new Date(m.at).toISOString() }),
        unknownFiles: m.unknownFiles,
      })),
  };
}

const emptyStatus = (): PersistedSyncStatus => ({ bucketBytes: 0, uploaded: [], leaving: [], moved: [] });

export function readStatus(targetHash: string | null): PersistedSyncStatus {
  if (targetHash === null) return emptyStatus();
  const raw = readJson(statusPath(targetHash)) ?? readJson(LEGACY_STATUS_PATH);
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
  if (Array.isArray(raw.uploaded)) status.uploaded = raw.uploaded.filter((p): p is string => typeof p === 'string');
  if (Array.isArray(raw.leaving)) {
    for (const v of raw.leaving) {
      if (!isRecord(v) || typeof v.cwd !== 'string' || !isCount(v.filesLeft) || !isCount(v.sharedFiles)) continue;
      status.leaving.push({ cwd: v.cwd, filesLeft: v.filesLeft, sharedFiles: v.sharedFiles });
    }
  }
  if (Array.isArray(raw.moved)) {
    for (const v of raw.moved) {
      if (!isRecord(v) || typeof v.cwd !== 'string' || !isCount(v.unknownFiles)) continue;
      status.moved.push({ cwd: v.cwd, ...(isTimestamp(v.at) ? { at: v.at } : {}), unknownFiles: v.unknownFiles });
    }
  }
  return status;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeStatus(targetHash: string, status: PersistedSyncStatus): void {
  const doc = {
    schema: STATUS_SCHEMA,
    targetHash,
    lastPush: status.lastPush,
    lastPull: status.lastPull,
    lastPushError: status.lastPushError,
    lastPullError: status.lastPullError,
    bucketBytes: status.bucketBytes,
    uploaded: status.uploaded,
    leaving: status.leaving,
    moved: status.moved,
  };
  writeJsonFile(statusPath(targetHash), doc);
}

export function removeStatus(targetHash: string): void {
  removeFile(statusPath(targetHash));
  const legacy = readJson(LEGACY_STATUS_PATH);
  if (isRecord(legacy) && legacy.targetHash === targetHash) removeFile(LEGACY_STATUS_PATH);
}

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
