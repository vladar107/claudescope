import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { SyncMissing } from '@claudescope/shared';
import { caFetch } from './ca-fetch.js';
import { checkKdfParams, type KdfParams, type SyncKeys } from './envelope.js';
import { S3Client } from './s3.js';
import { readJsonObject, removeFile, writeJsonFile } from './state-files.js';
import { DEFAULT_STORAGE, hasOwnBucket, readCaFile, syncStorage } from './storages.js';
import { SYNC_STATE_DIR, normalizeEndpoint, sweepTempFiles } from './upload-state.js';

export { SYNC_STATE_DIR };
export const SYNC_SECRET_ENV_VAR = 'CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY';

const KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface SyncTarget {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
}

function credentialsPath(id: string): string {
  return join(SYNC_STATE_DIR, id === DEFAULT_STORAGE ? 'credentials.json' : `credentials-${id}.json`);
}

export function secretAccessKey(id: string = DEFAULT_STORAGE): { value: string; source: 'env' | 'file' } | null {
  const env = id === DEFAULT_STORAGE ? process.env[SYNC_SECRET_ENV_VAR]?.trim() : undefined;
  if (env) return { value: env, source: 'env' };
  const saved = readJsonObject(credentialsPath(id))?.secretAccessKey;
  if (typeof saved === 'string' && saved.trim() !== '') return { value: saved.trim(), source: 'file' };
  return null;
}

export function saveSecretAccessKey(value: string | null, id: string = DEFAULT_STORAGE): void {
  const path = credentialsPath(id);
  if (value === null) {
    removeFile(path);
    sweepTempFiles(path, { anyPid: true });
    return;
  }
  const trimmed = value.trim();
  if (trimmed === '') throw new Error('secret access key must not be empty');
  writeJsonFile(path, { secretAccessKey: trimmed });
}

/** Null also for a storage on another one's bucket: the keys, the status and the upload state are per bucket. */
export function syncTarget(id: string = DEFAULT_STORAGE): SyncTarget | null {
  const s = syncStorage(id);
  if (!s || s.endpoint === '' || s.bucket === '' || !hasOwnBucket(s)) return null;
  return { endpoint: s.endpoint, region: s.region, bucket: s.bucket, accessKeyId: s.accessKeyId };
}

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

export function removeKeys(target: { endpoint: string; bucket: string }): void {
  removeFile(keysPath(target));
}

export function loadPinnedParams(target: { endpoint: string; bucket: string }): KdfParams | null {
  return loadKeys(target)?.params ?? null;
}

export function syncReadiness(id: string = DEFAULT_STORAGE): SyncMissing[] {
  const missing: SyncMissing[] = [];
  const storage = syncStorage(id);
  if (!storage?.endpoint) missing.push('endpoint');
  if (!storage?.bucket) missing.push('bucket');
  if (!storage?.accessKeyId) missing.push('accessKeyId');
  if (!secretAccessKey(id)) missing.push('secretAccessKey');
  if (storage?.caFile && !readCaFile(storage.caFile)) missing.push('caFile');
  if (storage && !hasOwnBucket(storage)) return [...missing, 'ownBucket'];
  const target = syncTarget(id);
  if (!target || !loadKeys(target)) missing.push('passphrase');
  return missing;
}

export function syncClient(id: string = DEFAULT_STORAGE): { client: S3Client; target: SyncTarget } | null {
  const storage = syncStorage(id);
  const target = syncTarget(id);
  const secret = secretAccessKey(id);
  if (!storage || !target || target.accessKeyId === '' || !secret) return null;
  const certificates = storage.caFile === '' ? [] : readCaFile(storage.caFile);
  if (!certificates) return null;
  const client = new S3Client(
    {
      endpoint: target.endpoint,
      region: target.region,
      bucket: target.bucket,
      accessKeyId: target.accessKeyId,
      secretAccessKey: secret.value,
    },
    certificates.length > 0 && new URL(target.endpoint).protocol === 'https:' ? { fetch: caFetch(certificates) } : {},
  );
  return { client, target };
}
