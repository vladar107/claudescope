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
export const SYNC_SECRET_ENV_VAR = 'CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY';

const CREDENTIALS_PATH = join(SYNC_STATE_DIR, 'credentials.json');
const PREFS_PATH = join(SYNC_STATE_DIR, 'sync.json');
const KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface SyncTarget {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
}

export interface SyncPrefs {
  projects: string[];
  forgotten: string[];
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return null;
}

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
    } catch {}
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

export function secretAccessKey(): { value: string; source: 'env' | 'file' } | null {
  const env = process.env[SYNC_SECRET_ENV_VAR]?.trim();
  if (env) return { value: env, source: 'env' };
  const saved = readJsonObject(CREDENTIALS_PATH)?.secretAccessKey;
  if (typeof saved === 'string' && saved.trim() !== '') return { value: saved.trim(), source: 'file' };
  return null;
}

export function saveSecretAccessKey(value: string | null): void {
  if (value === null) {
    removeFile(CREDENTIALS_PATH);
    sweepTempFiles(CREDENTIALS_PATH, { anyPid: true });
    return;
  }
  const trimmed = value.trim();
  if (trimmed === '') throw new Error('secret access key must not be empty');
  writeJsonFile(CREDENTIALS_PATH, { secretAccessKey: trimmed });
}

export function syncTarget(): SyncTarget | null {
  const endpoint = syncEndpoint();
  const bucket = syncBucket();
  if (endpoint === '' || bucket === '') return null;
  return { endpoint, region: syncRegion(), bucket, accessKeyId: syncAccessKeyId() };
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

export function loadPinnedParams(target: { endpoint: string; bucket: string }): KdfParams | null {
  return loadKeys(target)?.params ?? null;
}

function cleanProjects(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((p): p is string => typeof p === 'string' && p !== ''))];
}

function cleanForgotten(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter(isMachineId))];
}

export function loadSyncPrefs(): SyncPrefs {
  const o = readJsonObject(PREFS_PATH);
  return { projects: cleanProjects(o?.projects), forgotten: cleanForgotten(o?.forgotten) };
}

function saveSyncPrefs(prefs: SyncPrefs): void {
  writeJsonFile(PREFS_PATH, prefs);
}

export function saveProjects(projects: readonly string[]): void {
  saveSyncPrefs({ ...loadSyncPrefs(), projects: cleanProjects(projects) });
}

export function addForgotten(id: string): void {
  if (!isMachineId(id)) throw new Error('not a machine id');
  const prefs = loadSyncPrefs();
  if (prefs.forgotten.includes(id)) return;
  saveSyncPrefs({ ...prefs, forgotten: [...prefs.forgotten, id] });
}

export function removeForgotten(id: string): void {
  const prefs = loadSyncPrefs();
  if (!prefs.forgotten.includes(id)) return;
  saveSyncPrefs({ ...prefs, forgotten: prefs.forgotten.filter((f) => f !== id) });
}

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
