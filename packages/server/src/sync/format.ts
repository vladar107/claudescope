/**
 * Sync bucket layout and manifest format.
 *
 *   v1/bucket.json                        plaintext `{ formatVersion, kdf, keycheck }`
 *   v1/machines/<machineId>/manifest      sealed manifest JSON (the commit point of a push)
 *   v1/machines/<machineId>/seg/<id>      sealed, immutable transcript segments
 *
 * Segment ids are random 128-bit hex strings, not derived from any path, so
 * the bucket listing reveals neither project paths nor session ids; only the
 * sealed manifest maps them to files.
 *
 * `keycheck` is a known constant sealed with the key-check key, carried inside
 * `bucket.json` so a bucket is initialised by one conditional PUT: there is no
 * half-initialised state to repair.
 */

import { randomBytes } from 'node:crypto';
import {
  ENVELOPE_OVERHEAD,
  EnvelopeAuthError,
  checkKdfParams,
  deriveKeys,
  newKdfParams,
  open,
  seal,
  type EnvelopeAad,
  type KdfParams,
  type SyncKeys,
} from './envelope.js';
import type { S3Client } from './s3.js';

export const FORMAT_VERSION = 1;
/** The oldest reader that can read what this client writes. */
export const MIN_READER_VERSION = 1;

export const BUCKET_PREFIX = 'v1/';
export const BUCKET_JSON_KEY = `${BUCKET_PREFIX}bucket.json`;
export const MACHINES_PREFIX = `${BUCKET_PREFIX}machines/`;

/** Largest segment a writer may produce and a reader accepts. */
export const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
/** Largest sealed manifest a reader fetches; pass it as `maxBytes` to `getObject`. */
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
/** `bucket.json` holds a few hundred bytes; anything near this is not ours. */
const MAX_BUCKET_JSON_BYTES = 64 * 1024;

const KEYCHECK_PLAINTEXT = 'claudescope-sync keycheck v1';
const MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEGMENT_ID_RE = /^[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** Connector ids and source-root names; both become mirror directory names. */
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** A machine id is the lowercase UUID generated once per install. */
export function isMachineId(id: string): boolean {
  return MACHINE_ID_RE.test(id);
}

export function isSegmentId(id: string): boolean {
  return SEGMENT_ID_RE.test(id);
}

export function newSegmentId(): string {
  return randomBytes(16).toString('hex');
}

function assertMachineId(machineId: string): void {
  if (!isMachineId(machineId)) throw new Error(`Invalid machine id ${JSON.stringify(machineId)}`);
}

export function machinePrefix(machineId: string): string {
  assertMachineId(machineId);
  return `${MACHINES_PREFIX}${machineId}/`;
}

export function manifestKey(machineId: string): string {
  return `${machinePrefix(machineId)}manifest`;
}

export function segmentKey(machineId: string, segmentId: string): string {
  if (!isSegmentId(segmentId)) throw new Error(`Invalid segment id ${JSON.stringify(segmentId)}`);
  return `${machinePrefix(machineId)}seg/${segmentId}`;
}

export function manifestAad(machineId: string): EnvelopeAad {
  return { objectKey: manifestKey(machineId), machineId, segmentIndex: -1 };
}

/** Associated data for segment `index` of a file in `machineId`'s manifest. */
export function segmentAad(machineId: string, segmentId: string, index: number): EnvelopeAad {
  return { objectKey: segmentKey(machineId, segmentId), machineId, segmentIndex: index };
}

const KEYCHECK_AAD: EnvelopeAad = { objectKey: BUCKET_JSON_KEY, machineId: '', segmentIndex: -1 };

export interface ManifestSegment {
  id: string;
  size: number;
  sha256: string;
}

/**
 * Writers must drop files whose paths collide by case, Unicode form, or as a
 * directory prefix of another before sealing: the reader rejects the whole manifest.
 */
export interface ManifestFile {
  /** Connector id. */
  agent: string;
  /** Name of the connector's source root the file lives under (e.g. `projects`, `cli`, `app`). */
  root: string;
  /**
   * POSIX path relative to that root (see {@link isSafeRelPath}). The mirror
   * copy lands at `mirror/<machineId>/<agent>/<root>/<relPath>`.
   */
  relPath: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  /** The file's bytes, in order. */
  segments: ManifestSegment[];
}

export interface Manifest {
  formatVersion: number;
  minReaderVersion: number;
  /** Increases with every push from this machine. */
  seq: number;
  writtenAt: string;
  machine: { id: string; name: string; installNonce: string; home: string };
  projects: { cwd: string; gitRemote?: string }[];
  files: ManifestFile[];
}

export type ParseManifestResult =
  | { status: 'ok'; manifest: Manifest }
  /** Written for a newer reader; skip the machine, prune nothing. */
  | { status: 'too-new'; minReaderVersion: number }
  | { status: 'invalid'; reason: string };

/**
 * True for a relative POSIX path that stays inside its root: no leading `/`,
 * no empty, `.` or `..` segments, no backslashes, no NUL.
 */
export function isSafeRelPath(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.startsWith('/')) return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

class ManifestInvalid extends Error {}

function fail(reason: string): never {
  throw new ManifestInvalid(reason);
}

function obj(v: unknown, at: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(`${at} must be an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown, at: string, opts: { nonEmpty?: boolean } = {}): string {
  if (typeof v !== 'string' || (opts.nonEmpty && v === '')) {
    fail(`${at} must be a${opts.nonEmpty ? ' non-empty' : ''} string`);
  }
  return v;
}

function int(v: unknown, at: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) fail(`${at} must be an integer ≥ ${min}`);
  return v;
}

function arr(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) fail(`${at} must be an array`);
  return v;
}

function matching(v: unknown, re: RegExp, at: string): string {
  const s = str(v, at);
  if (!re.test(s)) fail(`${at} is malformed`);
  return s;
}

/**
 * Parse and strictly validate decrypted manifest JSON. Unknown fields are
 * dropped (a newer writer may add optional ones without raising
 * `minReaderVersion`); a manifest that needs a newer reader comes back as
 * `too-new` before its shape is checked.
 */
export function parseManifest(json: string): ParseManifestResult {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { status: 'invalid', reason: 'not JSON' };
  }
  try {
    const m = obj(raw, 'manifest');
    const minReaderVersion = int(m.minReaderVersion, 'minReaderVersion', 1);
    if (minReaderVersion > FORMAT_VERSION) return { status: 'too-new', minReaderVersion };
    const formatVersion = int(m.formatVersion, 'formatVersion', 1);
    if (minReaderVersion > formatVersion) fail('minReaderVersion exceeds formatVersion');

    const writtenAt = str(m.writtenAt, 'writtenAt');
    if (Number.isNaN(Date.parse(writtenAt))) fail('writtenAt is not a date');

    const mm = obj(m.machine, 'machine');
    const machine = {
      id: matching(mm.id, MACHINE_ID_RE, 'machine.id'),
      name: str(mm.name, 'machine.name'),
      installNonce: str(mm.installNonce, 'machine.installNonce', { nonEmpty: true }),
      home: str(mm.home, 'machine.home'),
    };

    const projects = arr(m.projects, 'projects').map((v, i) => {
      const p = obj(v, `projects[${i}]`);
      const project: Manifest['projects'][number] = { cwd: str(p.cwd, `projects[${i}].cwd`, { nonEmpty: true }) };
      if (p.gitRemote !== undefined) project.gitRemote = str(p.gitRemote, `projects[${i}].gitRemote`);
      return project;
    });

    const seenFiles = new Set<string>();
    const seenDirs = new Set<string>();
    const seenSegments = new Set<string>();
    const files = arr(m.files, 'files').map((v, i): ManifestFile => {
      const at = `files[${i}]`;
      const f = obj(v, at);
      const agent = matching(f.agent, ID_RE, `${at}.agent`);
      const root = matching(f.root, ID_RE, `${at}.root`);
      if (!isSafeRelPath(f.relPath)) fail(`${at}.relPath is not a safe relative path`);
      const relPath = f.relPath;
      // Case- and normalization-insensitive, as on APFS/NTFS: two such entries would land on one mirror file.
      const fileKey = `${agent}/${root}/${relPath}`.normalize('NFC').toLowerCase();
      if (seenFiles.has(fileKey) || seenDirs.has(fileKey)) fail(`${at} collides with another file's path`);
      // `a` as a file and `a/b` as a file can't both land in a mirror.
      const relStart = `${agent}/${root}/`.length;
      for (let cut = fileKey.indexOf('/', relStart); cut >= 0; cut = fileKey.indexOf('/', cut + 1)) {
        const dir = fileKey.slice(0, cut);
        if (seenFiles.has(dir)) fail(`${at} lies under another file's path`);
        seenDirs.add(dir);
      }
      seenFiles.add(fileKey);
      const size = int(f.size, `${at}.size`);
      if (typeof f.mtimeMs !== 'number' || !Number.isFinite(f.mtimeMs) || f.mtimeMs < 0) {
        fail(`${at}.mtimeMs must be a non-negative number`);
      }
      const segments = arr(f.segments, `${at}.segments`).map((sv, j) => {
        const sat = `${at}.segments[${j}]`;
        const s = obj(sv, sat);
        const id = matching(s.id, SEGMENT_ID_RE, `${sat}.id`);
        if (seenSegments.has(id)) fail(`${sat}.id is referenced twice`);
        seenSegments.add(id);
        const segSize = int(s.size, `${sat}.size`);
        if (segSize > MAX_SEGMENT_BYTES) fail(`${sat}.size exceeds ${MAX_SEGMENT_BYTES} bytes`);
        return { id, size: segSize, sha256: matching(s.sha256, SHA256_RE, `${sat}.sha256`) };
      });
      if (segments.reduce((sum, s) => sum + s.size, 0) !== size) fail(`${at} segment sizes don't add up to its size`);
      return {
        agent,
        root,
        relPath,
        size,
        mtimeMs: f.mtimeMs,
        sha256: matching(f.sha256, SHA256_RE, `${at}.sha256`),
        segments,
      };
    });

    return {
      status: 'ok',
      manifest: {
        formatVersion,
        minReaderVersion,
        seq: int(m.seq, 'seq'),
        writtenAt,
        machine,
        projects,
        files,
      },
    };
  } catch (err) {
    if (err instanceof ManifestInvalid) return { status: 'invalid', reason: err.message };
    throw err;
  }
}

/** The plaintext `bucket.json`. `keycheck` is base64 of the sealed key-check constant. */
export interface BucketJson {
  formatVersion: number;
  kdf: KdfParams;
  keycheck: string;
}

/** The passphrase doesn't open this bucket's key check. */
export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong sync passphrase: it does not match the one this bucket was set up with');
    this.name = 'WrongPassphraseError';
  }
}

/** `bucket.json` carries KDF parameters other than the ones this machine pinned. */
export class KdfDowngradeError extends Error {
  constructor() {
    super(
      "The bucket's key-derivation parameters differ from the ones this machine pinned at setup; " +
        'refusing to continue (possible downgrade or tampering)',
    );
    this.name = 'KdfDowngradeError';
  }
}

/** `bucket.json` is missing, malformed, or from a newer format. */
export class BucketFormatError extends Error {
  constructor(
    readonly reason: 'not-initialized' | 'invalid' | 'too-new',
    message: string,
  ) {
    super(message);
    this.name = 'BucketFormatError';
  }
}

export type InitBucketResult = { status: 'created'; keys: SyncKeys; params: KdfParams } | { status: 'exists' };

/**
 * Initialise an empty bucket with one `If-None-Match: *` PUT of
 * `bucket.json`, so two machines can't both initialise it. When the bucket
 * is already initialised nothing is written; open it instead. A HEAD first
 * guards providers that ignore the conditional header.
 */
export async function initBucket(
  client: S3Client,
  passphrase: string,
  opts: { kdf?: KdfParams } = {},
): Promise<InitBucketResult> {
  if ((await client.headObject(BUCKET_JSON_KEY)).status === 'ok') return { status: 'exists' };
  const { kdf, N, r, p, salt } = opts.kdf ?? newKdfParams();
  const params: KdfParams = { kdf, N, r, p, salt };
  // Derives (and validates params) before writing anything, so a failure leaves the bucket untouched.
  const keys = await deriveKeys(passphrase, params);
  const bucketJson: BucketJson = {
    formatVersion: FORMAT_VERSION,
    kdf: params,
    keycheck: seal(keys.checkKey, Buffer.from(KEYCHECK_PLAINTEXT, 'utf8'), KEYCHECK_AAD).toString('base64'),
  };
  const bytes = Buffer.from(JSON.stringify(bucketJson), 'utf8');
  const put = await client.putObject(BUCKET_JSON_KEY, bytes, { ifNoneMatch: '*' });
  if (put.status === 'exists') return { status: 'exists' };
  // A provider that ignores If-None-Match lets a racing machine overwrite ours:
  // only the machine that reads back its own bytes won.
  const back = await client.getObject(BUCKET_JSON_KEY, { maxBytes: MAX_BUCKET_JSON_BYTES });
  if (back.status !== 'ok' || !bytes.equals(back.body)) return { status: 'exists' };
  return { status: 'created', keys, params };
}

/**
 * Open an initialised bucket: read `bucket.json`, refuse KDF parameters below
 * the floor or different from `pinned`, derive the keys, and verify them
 * against the key check. Returns the params so the caller can pin them.
 */
export async function openBucket(
  client: S3Client,
  passphrase: string,
  pinned?: KdfParams,
): Promise<{ keys: SyncKeys; params: KdfParams }> {
  const { params, keycheck } = await readBucketJson(client);
  if (pinned && !sameKdfParams(params, pinned)) throw new KdfDowngradeError();
  const keys = await deriveKeys(passphrase, params);
  let plaintext: Buffer;
  try {
    plaintext = open(keys.checkKey, keycheck, KEYCHECK_AAD);
  } catch (err) {
    if (err instanceof EnvelopeAuthError) throw new WrongPassphraseError();
    throw err;
  }
  if (plaintext.toString('utf8') !== KEYCHECK_PLAINTEXT) throw new WrongPassphraseError();
  return { keys, params };
}

async function readBucketJson(client: S3Client): Promise<{ params: KdfParams; keycheck: Buffer }> {
  const invalid = (detail: string) => new BucketFormatError('invalid', `Sync bucket ${BUCKET_JSON_KEY} ${detail}`);
  const res = await client.getObject(BUCKET_JSON_KEY, { maxBytes: MAX_BUCKET_JSON_BYTES });
  if (res.status === 'not-found') {
    throw new BucketFormatError('not-initialized', `Sync bucket is not initialised (no ${BUCKET_JSON_KEY})`);
  }
  if (res.status !== 'ok') throw invalid('could not be read');
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(res.body).toString('utf8'));
  } catch {
    throw invalid('is not JSON');
  }
  if (typeof raw !== 'object' || raw === null) throw invalid('is not an object');
  const { formatVersion, kdf, keycheck } = raw as Record<string, unknown>;
  if (typeof formatVersion !== 'number' || !Number.isSafeInteger(formatVersion) || formatVersion < 1) {
    throw invalid('has no valid formatVersion');
  }
  if (formatVersion > FORMAT_VERSION) {
    throw new BucketFormatError('too-new', `Sync bucket format ${formatVersion} needs a newer Claudescope`);
  }
  const params = checkKdfParams(kdf);
  const sealed = typeof keycheck === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(keycheck)
    ? Buffer.from(keycheck, 'base64')
    : undefined;
  if (!sealed || sealed.length < ENVELOPE_OVERHEAD) throw invalid('has no valid keycheck');
  return { params, keycheck: sealed };
}

function sameKdfParams(a: KdfParams, b: KdfParams): boolean {
  return a.kdf === b.kdf && a.N === b.N && a.r === b.r && a.p === b.p && a.salt === b.salt;
}
