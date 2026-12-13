import type { SyncError } from '@claudescope/shared';
import { loadPinnedParams, saveKeys, saveProjects, saveSecretAccessKey, syncClient } from './config.js';
import { InvalidKdfParamsError, WeakKdfParamsError, type KdfParams, type SyncKeys } from './envelope.js';
import { BucketFormatError, KdfDowngradeError, WrongPassphraseError, initBucket, openBucket } from './format.js';
import { toSyncError } from './status.js';

export type SetupErrorCode =
  | 'not-configured'
  | 'busy'
  | 'invalid-passphrase'
  | 'not-initialized'
  | 'wrong-passphrase'
  | 'kdf-mismatch'
  | 'bucket-invalid'
  | 'bucket-too-new'
  | 's3'
  | 'local-io';

export type SetupResult =
  | { status: 'opened' | 'created' }
  | { error: SetupErrorCode; syncError?: SyncError };

export const MIN_NEW_PASSPHRASE_CHARS = 12;
export const MAX_PASSPHRASE_CHARS = 1024;
const MAX_SECRET_CHARS = 256;
const MAX_PROJECTS = 10_000;
const MAX_PROJECT_LENGTH = 4096;
const SECRET_RE = new RegExp(`^[^\\s\\p{Cc}]{1,${MAX_SECRET_CHARS}}$`, 'u');
const CONTROL_RE = /\p{Cc}/u;

let setupRunning = false;

function charCount(s: string, limit: number): number {
  return s.length > 2 * limit ? Infinity : [...s].length;
}

function validPassphrase(passphrase: unknown, create: boolean): passphrase is string {
  if (typeof passphrase !== 'string') return false;
  if (create && passphrase.trim() === '') return false;
  const chars = charCount(passphrase, MAX_PASSPHRASE_CHARS);
  return chars >= (create ? MIN_NEW_PASSPHRASE_CHARS : 1) && chars <= MAX_PASSPHRASE_CHARS;
}

function setupError(err: unknown): SetupResult {
  if (err instanceof WrongPassphraseError) return { error: 'wrong-passphrase' };
  if (err instanceof KdfDowngradeError) return { error: 'kdf-mismatch' };
  if (err instanceof BucketFormatError) {
    if (err.reason === 'not-initialized') return { error: 'not-initialized' };
    return { error: err.reason === 'too-new' ? 'bucket-too-new' : 'bucket-invalid' };
  }
  if (err instanceof WeakKdfParamsError || err instanceof InvalidKdfParamsError) return { error: 'bucket-invalid' };
  return { error: 's3', syncError: toSyncError(err, new Date()) };
}

export async function setupPassphrase(req: { passphrase: unknown; create?: unknown }): Promise<SetupResult> {
  const create = req.create === true;
  if (!validPassphrase(req.passphrase, create)) return { error: 'invalid-passphrase' };
  const passphrase = req.passphrase;
  const configured = syncClient();
  if (!configured) return { error: 'not-configured' };
  if (setupRunning) return { error: 'busy' };
  setupRunning = true;
  const { client, target } = configured;
  let opened: { keys: SyncKeys; params: KdfParams } | undefined;
  try {
    let status: 'opened' | 'created' = 'opened';
    const pinned = loadPinnedParams(target) ?? undefined;
    try {
      opened = await openBucket(client, passphrase, pinned);
    } catch (err) {
      if (!(err instanceof BucketFormatError && err.reason === 'not-initialized' && create)) throw err;
      const init = await initBucket(client, passphrase);
      if (init.status === 'created') {
        opened = { keys: init.keys, params: init.params };
        status = 'created';
      } else {
        opened = await openBucket(client, passphrase, pinned);
      }
    }
    try {
      saveKeys(target, opened.keys, opened.params);
    } catch {
      return { error: 'local-io' };
    }
    return { status };
  } catch (err) {
    return setupError(err);
  } finally {
    opened?.keys.encKey.fill(0);
    opened?.keys.checkKey.fill(0);
    setupRunning = false;
  }
}

export function setCredentials(secret: unknown): { ok: true } | { error: 'invalid-secret' } {
  if (secret === null) {
    saveSecretAccessKey(null);
    return { ok: true };
  }
  if (typeof secret !== 'string') return { error: 'invalid-secret' };
  const trimmed = secret.trim();
  if (!SECRET_RE.test(trimmed)) return { error: 'invalid-secret' };
  saveSecretAccessKey(trimmed);
  return { ok: true };
}

export function setProjects(projects: unknown): { ok: true; projects: string[] } | { error: 'invalid-projects' } {
  if (!Array.isArray(projects) || projects.length > MAX_PROJECTS) return { error: 'invalid-projects' };
  for (const p of projects) {
    if (typeof p !== 'string' || p === '' || p.length > MAX_PROJECT_LENGTH || CONTROL_RE.test(p)) {
      return { error: 'invalid-projects' };
    }
  }
  const unique = [...new Set(projects as string[])];
  saveProjects(unique);
  return { ok: true, projects: unique };
}
