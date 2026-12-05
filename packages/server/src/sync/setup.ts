/**
 * Sync setup: open (or, when asked, initialise) the bucket with a passphrase
 * and save the derived keys, plus the two other writes the setup screen
 * makes — the S3 secret and the opted-in projects.
 *
 * Every outcome is a code: the passphrase, the keys, and raw error text (which
 * can carry the endpoint or the access key id) never reach a result, a thrown
 * error, or a log.
 */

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

/** Shortest passphrase accepted when initialising a bucket, in characters. */
export const MIN_NEW_PASSPHRASE_CHARS = 12;
/** Longest passphrase accepted, in characters. */
export const MAX_PASSPHRASE_CHARS = 1024;
const MAX_SECRET_CHARS = 256;
const MAX_PROJECTS = 10_000;
const MAX_PROJECT_LENGTH = 4096;
const SECRET_RE = new RegExp(`^[^\\s\\p{Cc}]{1,${MAX_SECRET_CHARS}}$`, 'u');
const CONTROL_RE = /\p{Cc}/u;

let setupRunning = false;

/** Length in code points; anything over twice the limit in UTF-16 units is over it anyway. */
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

/**
 * Open the configured bucket with `passphrase` and save its keys, pinned to
 * the bucket's KDF params. An uninitialised bucket is set up only when
 * `create` is true, so a mistyped bucket name is never initialised.
 * Single-flight: each call runs scrypt, so a second caller gets `busy`.
 *
 * The client and target are read once at the start, so a settings edit while
 * scrypt runs can't save one bucket's keys under another bucket's name.
 */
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
        // Another machine initialised the bucket first: its passphrase must match ours.
        opened = await openBucket(client, passphrase, pinned);
      }
    }
    try {
      saveKeys(target, opened.keys, opened.params);
    } catch {
      // A disk failure in the state dir, not a bucket or credentials problem.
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

/**
 * Save the S3 secret access key (trimmed), or clear it with null. Refuses an
 * empty or over-long value and one with whitespace or control characters
 * inside, which no S3 provider issues.
 */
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

/**
 * Replace the opted-in projects. Values are `sessions.project_cwd` strings;
 * they need not exist on disk or in the index (a project can be opted in
 * before its sessions are indexed). Duplicates are dropped, order kept.
 */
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
