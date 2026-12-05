/**
 * Sync configuration that does not belong in the settings registry: the S3
 * secret, the derived keys, and per-machine choices. Each lives in its own
 * owner-only file under `<CLAUDESCOPE_HOME>/sync/`, so no generic settings
 * consumer (the settings API, its UI) can ever list a secret.
 *
 * - `credentials.json` — the S3 secret access key; the env var wins.
 * - `keys-<target hash>.json` — the derived keys and the pinned KDF params of
 *   one (endpoint origin, bucket). Another target finds no keys, so a bucket
 *   edit asks for the passphrase again instead of pushing with foreign keys.
 * - `sync.json` — opted-in projects and forgotten machine ids. Per-machine
 *   data, not configuration: no env layer.
 *
 * The passphrase itself is never stored. A missing or torn file reads as
 * unset, never as an error: every reader here sits behind a status route.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncMissing } from '@claudescope/shared';
import { STATE_FILE_MODE, ensureStateDir } from '../config.js';
import { isMachineId } from '../machine.js';
import { syncAccessKeyId, syncBucket, syncEndpoint, syncRegion } from '../settings.js';
import { checkKdfParams, type KdfParams, type SyncKeys } from './envelope.js';
import { S3Client } from './s3.js';
import { SYNC_STATE_DIR, normalizeEndpoint, sweepTempFiles } from './upload-state.js';

export { SYNC_STATE_DIR };
/** Env var that overrides the saved S3 secret access key. */
export const SYNC_SECRET_ENV_VAR = 'CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY';

const CREDENTIALS_PATH = join(SYNC_STATE_DIR, 'credentials.json');
const PREFS_PATH = join(SYNC_STATE_DIR, 'sync.json');
const KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** The bucket sync talks to, from the settings. The secret is separate. */
export interface SyncTarget {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
}

export interface SyncPrefs {
  /** Opted-in projects, as `sessions.project_cwd` values. */
  projects: string[];
  /** Machine ids never pulled again until unforgotten. */
  forgotten: string[];
}

/** Read and parse a JSON object; missing, unreadable, or torn → null. */
function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* missing or torn: read as unset (the error text may quote the file) */
  }
  return null;
}

/**
 * Write a JSON file under {@link SYNC_STATE_DIR} owner-only, through a
 * randomly named temp file renamed into place; temp files of dead writers
 * are swept first.
 */
export function writeJsonFile(path: string, data: unknown): void {
  ensureStateDir();
  ensureStateDir(SYNC_STATE_DIR);
  sweepTempFiles(path);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: STATE_FILE_MODE });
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

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** The S3 secret access key and where it came from; null when unset. */
export function secretAccessKey(): { value: string; source: 'env' | 'file' } | null {
  const env = process.env[SYNC_SECRET_ENV_VAR]?.trim();
  if (env) return { value: env, source: 'env' };
  const saved = readJsonObject(CREDENTIALS_PATH)?.secretAccessKey;
  if (typeof saved === 'string' && saved.trim() !== '') return { value: saved.trim(), source: 'file' };
  return null;
}

/** Save the S3 secret access key; null deletes the saved one. */
export function saveSecretAccessKey(value: string | null): void {
  if (value === null) {
    removeFile(CREDENTIALS_PATH);
    // A recycled pid must not keep a crashed write's copy of the secret alive.
    sweepTempFiles(CREDENTIALS_PATH, { anyPid: true });
    return;
  }
  const trimmed = value.trim();
  if (trimmed === '') throw new Error('secret access key must not be empty');
  writeJsonFile(CREDENTIALS_PATH, { secretAccessKey: trimmed });
}

// ---------------------------------------------------------------------------
// Target and keys
// ---------------------------------------------------------------------------

/** The configured bucket; null while the endpoint or the bucket is unset. */
export function syncTarget(): SyncTarget | null {
  const endpoint = syncEndpoint();
  const bucket = syncBucket();
  if (endpoint === '' || bucket === '') return null;
  return { endpoint, region: syncRegion(), bucket, accessKeyId: syncAccessKeyId() };
}

/** Stable id of a target, normalised like `uploadStatePath` (minus the machine id). */
export function targetHash(target: { endpoint: string; bucket: string }): string {
  return createHash('sha256')
    .update(`${normalizeEndpoint(target.endpoint)}\n${target.bucket}`)
    .digest('hex')
    .slice(0, 32);
}

function keysPath(target: { endpoint: string; bucket: string }): string {
  return join(SYNC_STATE_DIR, `keys-${targetHash(target)}.json`);
}

function decodeKey(v: unknown): Buffer | null {
  if (typeof v !== 'string' || !BASE64_RE.test(v)) return null;
  const bytes = Buffer.from(v, 'base64');
  return bytes.length === KEY_BYTES ? bytes : null;
}

/**
 * Save the keys derived for `target` with the params they were derived
 * with. Throws on keys or params that {@link loadKeys} would refuse.
 */
export function saveKeys(
  target: { endpoint: string; bucket: string },
  keys: SyncKeys,
  params: KdfParams,
): void {
  if (keys.encKey.length !== KEY_BYTES || keys.checkKey.length !== KEY_BYTES) {
    throw new Error(`sync keys must be ${KEY_BYTES} bytes`);
  }
  const kdf = checkKdfParams(params);
  writeJsonFile(keysPath(target), {
    endpoint: normalizeEndpoint(target.endpoint),
    bucket: target.bucket,
    encKey: keys.encKey.toString('base64'),
    checkKey: keys.checkKey.toString('base64'),
    kdf,
  });
}

/**
 * The keys saved for `target`, or null when there are none usable: a missing
 * or torn file, a key that is not 32 bytes, params that fail
 * `checkKdfParams`, or a file whose stored endpoint origin or bucket differ
 * from the target (a copied file or a hash collision).
 */
export function loadKeys(
  target: { endpoint: string; bucket: string },
): { keys: SyncKeys; params: KdfParams } | null {
  const o = readJsonObject(keysPath(target));
  if (!o) return null;
  if (typeof o.endpoint !== 'string' || normalizeEndpoint(o.endpoint) !== normalizeEndpoint(target.endpoint)) {
    return null;
  }
  if (o.bucket !== target.bucket) return null;
  const encKey = decodeKey(o.encKey);
  const checkKey = decodeKey(o.checkKey);
  if (!encKey || !checkKey) return null;
  let params: KdfParams;
  try {
    params = checkKdfParams(o.kdf);
  } catch {
    return null;
  }
  return { keys: { encKey, checkKey }, params };
}

/** The KDF params pinned for `target` when its keys were saved; null without keys. */
export function loadPinnedParams(target: { endpoint: string; bucket: string }): KdfParams | null {
  return loadKeys(target)?.params ?? null;
}

// ---------------------------------------------------------------------------
// Per-machine preferences
// ---------------------------------------------------------------------------

function cleanProjects(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((p): p is string => typeof p === 'string' && p !== ''))];
}

function cleanForgotten(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter(isMachineId))];
}

/** Opted-in projects and forgotten machines; a missing or torn file reads empty. */
export function loadSyncPrefs(): SyncPrefs {
  const o = readJsonObject(PREFS_PATH);
  return { projects: cleanProjects(o?.projects), forgotten: cleanForgotten(o?.forgotten) };
}

function saveSyncPrefs(prefs: SyncPrefs): void {
  writeJsonFile(PREFS_PATH, prefs);
}

/** Replace the opted-in projects (empty strings and duplicates dropped). */
export function saveProjects(projects: readonly string[]): void {
  saveSyncPrefs({ ...loadSyncPrefs(), projects: cleanProjects(projects) });
}

/** Add a machine id to the forgotten list. Throws on a malformed id. */
export function addForgotten(id: string): void {
  if (!isMachineId(id)) throw new Error('not a machine id');
  const prefs = loadSyncPrefs();
  if (prefs.forgotten.includes(id)) return;
  saveSyncPrefs({ ...prefs, forgotten: [...prefs.forgotten, id] });
}

/** Remove a machine id from the forgotten list. */
export function removeForgotten(id: string): void {
  const prefs = loadSyncPrefs();
  if (!prefs.forgotten.includes(id)) return;
  saveSyncPrefs({ ...prefs, forgotten: prefs.forgotten.filter((f) => f !== id) });
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

/** What sync still needs before it can run, in setup order. Empty = ready. */
export function syncReadiness(): SyncMissing[] {
  const missing: SyncMissing[] = [];
  if (syncEndpoint() === '') missing.push('endpoint');
  if (syncBucket() === '') missing.push('bucket');
  if (syncAccessKeyId() === '') missing.push('accessKeyId');
  if (!secretAccessKey()) missing.push('secretAccessKey');
  const target = syncTarget();
  if (!target || !loadKeys(target)) missing.push('passphrase');
  return missing;
}

/**
 * An S3 client for the configured target, or null while the target, the
 * access key id, or the secret is unset. Settings are read once, here, so a
 * run that keeps the client never mixes two buckets.
 */
export function syncClient(): { client: S3Client; target: SyncTarget } | null {
  const target = syncTarget();
  const secret = secretAccessKey();
  if (!target || target.accessKeyId === '' || !secret) return null;
  const client = new S3Client({
    endpoint: target.endpoint,
    region: target.region,
    bucket: target.bucket,
    accessKeyId: target.accessKeyId,
    secretAccessKey: secret.value,
  });
  return { client, target };
}
