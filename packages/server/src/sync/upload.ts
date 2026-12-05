/**
 * One sync push: upload the transcripts of the opted-in projects recorded on
 * this machine as sealed, immutable segments, then commit them with one
 * sealed manifest (see docs/plans/0104-sync-upload.md).
 *
 * Order matters for safety:
 *   1. Fetch and verify this machine's own remote manifest. Any doubt — a read
 *      failure, a manifest that doesn't open or parse or needs a newer reader,
 *      another install's nonce, a manifest this state never committed (a
 *      copied state dir), a 404 after this machine pushed before — aborts
 *      before anything is written or deleted.
 *   2. Select, diff, and build the complete next manifest (size-checked and
 *      parsed) before the first segment PUT.
 *   3. PUT segments with `If-None-Match: *`, then the manifest last. A push
 *      that dies in between leaves the previous manifest and every segment it
 *      references intact. When a segment PUT fails for good, the files whose
 *      segments all landed are still committed, so a slow link makes progress.
 *   4. Collect segments no manifest references any more, after a grace period.
 *
 * The manifest is sticky: entries of the previous manifest are carried as
 * they are, and only the currently selected files replace theirs. A filtered
 * shared file follows the same rule per line: turned-off sessions keep the
 * lines last uploaded for them, and only selected sessions are read anew.
 */

import { createHash, type Hash } from 'node:crypto';
import { open as openFile, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { localMachine } from '../machine.js';
import { isPreEpochMtime } from '../util/mtime.js';
import { ENVELOPE_OVERHEAD, EnvelopeAuthError, open, seal, type SyncKeys } from './envelope.js';
import {
  FORMAT_VERSION,
  MAX_MANIFEST_BYTES,
  MIN_READER_VERSION,
  machinePrefix,
  manifestAad,
  manifestKey,
  newSegmentId,
  parseManifest,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
  type ManifestSegment,
} from './format.js';
import { sha256Hex, type S3Client } from './s3.js';
import {
  GC_GRACE_MS,
  dropCollisions,
  dueForDeletion,
  forgetDeleted,
  isUnchanged,
  observePass,
  planFile,
  retireSegments,
  segmentRanges,
  type FilePlan,
} from './upload-plan.js';
import { entryKey, select, type Candidate } from './upload-select.js';
import { purgeMachinePrefix, type PurgeResult } from './purge.js';
import { loadUploadState, saveUploadState, uploadStatePath, type UploadState } from './upload-state.js';

export { PreviousSharedFileError } from './upload-select.js';
export { PurgeIncompleteError, type PurgeResult } from './purge.js';

export interface PushOptions {
  client: S3Client;
  keys: SyncKeys;
  /** Identifies the local state file; the client already points at the same bucket. */
  target: { endpoint: string; bucket: string };
  /** Opted-in projects, as `sessions.project_cwd` values. */
  projects: readonly string[];
  now?: () => number;
  /**
   * Checked before every S3 call and between files, so a request already in
   * flight runs to the client's timeout. An abort before the manifest PUT
   * commits nothing and rejects with the signal's reason; once the manifest
   * is committed the push completes (skipping segment collection). Calls
   * joined into one queued push share it: any one of their signals aborts it.
   */
  signal?: AbortSignal;
  /**
   * Test seam: the sealed manifest size limit. Defaults to, and is capped at,
   * {@link MAX_MANIFEST_BYTES}, the limit every reader fetches with.
   */
  maxManifestBytes?: number;
}

export type PushSkipReason =
  | 'unreadable'
  | 'changed-while-reading'
  | 'path-collision'
  | 'outside-root'
  | 'mixed-projects';

export interface SkippedFile {
  relPath: string;
  agent: string;
  reason: PushSkipReason;
}

export interface PushResult {
  status: 'pushed' | 'unchanged';
  /** The `seq` of the manifest now in the bucket (0 when there is none). */
  seq: number;
  /** Files whose content was uploaded (new segments), not counting mtime-only refreshes. */
  filesUploaded: number;
  segmentsUploaded: number;
  /** Sealed bytes PUT, segments and manifest. */
  bytesUploaded: number;
  segmentsDeleted: number;
  /** Selected files left out of this push; a previously uploaded copy stays in the manifest. */
  skipped: SkippedFile[];
}

/** The remote manifest under this machine id carries another install's nonce: a copied state dir. */
export class ClonedStateDirError extends Error {
  constructor() {
    super(
      "This machine's sync manifest was written by another install with the same machine id " +
        '(a copied ~/.claudescope?); refusing to push over it',
    );
    this.name = 'ClonedStateDirError';
  }
}

/** This machine pushed before, yet its manifest is gone: wrong bucket, or the manifest was deleted. */
export class ManifestMissingError extends Error {
  constructor() {
    super(
      "This machine's sync manifest is missing from the bucket although it pushed there before " +
        '(wrong bucket, or the manifest was deleted); refusing to push so the uploaded history is kept',
    );
    this.name = 'ManifestMissingError';
  }
}

/** The remote manifest does not open (`auth`), does not parse (`invalid`), or needs a newer reader (`too-new`). */
export class ManifestUnreadableError extends Error {
  constructor(readonly reason: 'invalid' | 'too-new' | 'auth') {
    super(
      reason === 'auth'
        ? "This machine's sync manifest does not decrypt with the current key"
        : reason === 'too-new'
          ? "This machine's sync manifest was written by a newer Claudescope; update before pushing"
          : "This machine's sync manifest is malformed",
    );
    this.name = 'ManifestUnreadableError';
  }
}

/** A push that was waiting when a purge of its target was requested; it never ran. */
export class PushCancelledError extends Error {
  constructor() {
    super("The sync push was cancelled because this machine's uploads are being purged");
    this.name = 'PushCancelledError';
  }
}

/** The next manifest would exceed what a reader accepts; nothing was uploaded. */
export class ManifestTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    limit: number = MAX_MANIFEST_BYTES,
  ) {
    super(`The sync manifest would be ${bytes} bytes, over the ${limit}-byte limit; nothing was uploaded`);
    this.name = 'ManifestTooLargeError';
  }
}

/** Uploads per push in flight at once (each one file, read in order). */
const UPLOAD_CONCURRENCY = 4;
/** Fresh segment ids tried when one is already taken. */
const SEGMENT_ID_ATTEMPTS = 5;
/** Tries per segment PUT before the push gives up on that file. */
const SEGMENT_PUT_ATTEMPTS = 2;
/** A sealed segment is up to 8 MiB: allow a slow link far longer than the client's default. */
const SEGMENT_PUT_TIMEOUT_MS = 5 * 60 * 1000;
const HASH_CHUNK_BYTES = 1024 * 1024;
/** Stands in for a digest until the bytes are read; the same length, so the size check is exact. */
const PLACEHOLDER_SHA256 = '0'.repeat(64);

interface QueuedPush {
  opts: PushOptions;
  /** The signals of every caller joined into this push. */
  signals: AbortSignal[];
  promise: Promise<PushResult>;
  /** Set by a purge requested while this push waited: it rejects instead of running. */
  cancelled?: boolean;
}

/** The running push or purge and the waiting push per target, keyed by push state path. */
const queues = new Map<string, { running?: Promise<unknown>; waiting?: QueuedPush }>();

/**
 * Run one push. Pushes to one target never overlap: a call made while one
 * runs waits for it, and at most one call waits. A call made while another
 * already waits joins it: it replaces the waiting push's projects (and its
 * client and keys, which reach the same target), its signal is added so any
 * joined caller's abort aborts the shared push, and every joined caller gets
 * that push's result. Pushes to different targets run independently.
 */
export function pushOnce(opts: PushOptions): Promise<PushResult> {
  const key = uploadStatePath(opts.target, localMachine().id);
  let queue = queues.get(key);
  if (!queue) queues.set(key, (queue = {}));
  const { running, waiting } = queue;
  if (waiting) {
    waiting.opts = { ...waiting.opts, projects: opts.projects, client: opts.client, keys: opts.keys };
    if (opts.signal) waiting.signals.push(opts.signal);
    return waiting.promise;
  }
  if (!running) return start(key, opts);
  const signals = opts.signal ? [opts.signal] : [];
  let queued: QueuedPush | undefined;
  const promise = running.then(settled, settled).then(() => {
    if (queued!.cancelled) throw new PushCancelledError();
    queue.waiting = undefined;
    const { opts: latest } = queued!;
    return start(key, signals.length > 0 ? { ...latest, signal: AbortSignal.any(signals) } : latest);
  });
  queued = { opts, signals, promise };
  queue.waiting = queued;
  return promise;
}

const settled = (): void => undefined;

function start(key: string, opts: PushOptions): Promise<PushResult> {
  return occupy(key, runPush(opts));
}

/** Record `run` as the target's running push or purge until it settles. */
function occupy<T>(key: string, run: Promise<T>): Promise<T> {
  const queue = queues.get(key)!;
  queue.running = run;
  const clear = (): void => {
    if (queue.running !== run) return;
    queue.running = undefined;
    if (!queue.waiting) queues.delete(key);
  };
  run.then(clear, clear);
  return run;
}

export interface PurgeOptions {
  client: S3Client;
  /** Read the remote manifest's `seq`, which the next push continues above. */
  keys: SyncKeys;
  /** Identifies the local state file; the client already points at the same bucket. */
  target: { endpoint: string; bucket: string };
  /** Checked before every S3 call. An abort leaves the purge partial; running it again finishes it. */
  signal?: AbortSignal;
}

/**
 * Delete everything this machine uploaded to `target` and reset its push
 * state, so the next push uploads from scratch. Only the highest `seq`
 * reached survives, as {@link UploadState.seqFloor}: the next manifest
 * continues above it, so readers accept it and prune the purged files from
 * their mirrors. A purge does not change which projects are opted in; a push
 * made afterwards uploads them again.
 *
 * A purge never overlaps a push to the same target: it runs after the running
 * one, and a push waiting when the purge is requested is rejected with
 * {@link PushCancelledError}, because its projects were chosen before the
 * purge. A push requested later runs after it. The state is reset only once
 * the prefix lists empty; a purge cut short keeps it, so the next push
 * refuses with {@link ManifestMissingError} instead of uploading next to the
 * remains.
 */
export function purgeUploads(opts: PurgeOptions): Promise<PurgeResult> {
  const machineId = localMachine().id;
  const key = uploadStatePath(opts.target, machineId);
  let queue = queues.get(key);
  if (!queue) queues.set(key, (queue = {}));
  if (queue.waiting) {
    queue.waiting.cancelled = true;
    queue.waiting = undefined;
  }
  const before = queue.running ?? Promise.resolve();
  const run = before.then(settled, settled).then(async () => {
    opts.signal?.throwIfAborted();
    const state = loadUploadState(key);
    const remote = await remoteSeq(opts.client, opts.keys, machineId);
    const seqFloor = Math.max(state.seqFloor ?? 0, state.manifest?.seq ?? 0, state.pendingSeq ?? 0, remote ?? 0);
    const result = await purgeMachinePrefix(opts.client, machineId, opts.signal);
    saveUploadState(key, { gc: {}, sharedCache: {}, ...(seqFloor > 0 ? { seqFloor } : {}) });
    return result;
  });
  return occupy(key, run);
}

/** The `seq` of this machine's remote manifest, or undefined when there is none or it does not read. */
async function remoteSeq(client: S3Client, keys: SyncKeys, machineId: string): Promise<number | undefined> {
  const res = await client.getObject(manifestKey(machineId), { maxBytes: MAX_MANIFEST_BYTES });
  if (res.status !== 'ok') return undefined;
  try {
    const parsed = parseManifest(open(keys.encKey, res.body, manifestAad(machineId)).toString('utf8'));
    return parsed.status === 'ok' ? parsed.manifest.seq : undefined;
  } catch (err) {
    if (err instanceof EnvelopeAuthError) return undefined;
    throw err;
  }
}

interface UploadJob {
  key: string;
  candidate: Candidate;
  prev: ManifestFile | undefined;
  /** The entry in the next manifest; its digests are filled in once uploaded. */
  entry: ManifestFile;
  size: number;
  /** The source's own mtime, which may be negative; the entry's is clamped. */
  sourceMtimeMs: number;
  /** Already fed the carried prefix for an append; fed each uploaded byte in order. */
  hash: Hash;
  base: ManifestSegment[];
  ranges: { index: number; start: number; end: number; id: string }[];
  uploadedIds: string[];
}

/** A file that vanished, became unreadable, or changed under the read: left out of this push. */
class SkipFile extends Error {
  constructor(readonly reason: PushSkipReason) {
    super(reason);
  }
}

const manifestSegmentIds = (m: Manifest | undefined): string[] =>
  m?.files.flatMap((f) => f.segments.map((s) => s.id)) ?? [];

/** The push state file, written only when its content changed. */
class StateStore {
  #saved: string;

  constructor(
    readonly path: string,
    readonly state: UploadState,
  ) {
    this.#saved = JSON.stringify(state);
  }

  save(): void {
    const serialized = JSON.stringify(this.state);
    if (serialized === this.#saved) return;
    saveUploadState(this.path, serialized);
    this.#saved = serialized;
  }
}

/** What one push carries between its steps. */
interface Pass {
  opts: PushOptions;
  machineId: string;
  now: number;
  store: StateStore;
  result: PushResult;
}

/** The sealed manifest size limit: the test seam, never above what readers accept. */
const manifestLimit = (opts: PushOptions): number =>
  Math.min(opts.maxManifestBytes ?? MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES);

async function runPush(opts: PushOptions): Promise<PushResult> {
  const { client, keys, signal } = opts;
  signal?.throwIfAborted();
  const machine = localMachine();
  const statePath = uploadStatePath(opts.target, machine.id);
  const state = loadUploadState(statePath);
  const pass: Pass = {
    opts,
    machineId: machine.id,
    now: (opts.now ?? Date.now)(),
    store: new StateStore(statePath, state),
    result: {
      status: 'unchanged',
      seq: 0,
      filesUploaded: 0,
      segmentsUploaded: 0,
      bytesUploaded: 0,
      segmentsDeleted: 0,
      skipped: [],
    },
  };
  const sweepOwed = state.interrupted === true;

  const prev = await fetchOwnManifest(client, keys, machine, state);
  if (prev) state.manifest = prev;
  delete state.pendingSeq;
  pass.result.seq = prev?.seq ?? 0;

  const projects = [...new Set(opts.projects.filter((p) => p !== ''))];
  const selection = await select({
    client,
    keys,
    machineId: machine.id,
    projects,
    prev,
    state,
    skipped: pass.result.skipped,
    signal,
  });

  const { files, jobs } = await planFiles(pass, prev, selection.candidates.values());
  const next: Manifest = {
    formatVersion: FORMAT_VERSION,
    minReaderVersion: MIN_READER_VERSION,
    seq: Math.max(prev?.seq ?? 0, state.seqFloor ?? 0) + 1,
    writtenAt: new Date(pass.now).toISOString(),
    machine: { id: machine.id, name: machine.name, installNonce: machine.installNonce, home: homedir() },
    projects: nextProjects(prev, projects, selection.projectsWithEntries),
    files,
  };
  const json = JSON.stringify(next);
  const estimate = Buffer.byteLength(json, 'utf8') + ENVELOPE_OVERHEAD;
  if (estimate > manifestLimit(opts)) throw new ManifestTooLargeError(estimate, manifestLimit(opts));
  const planned = parseManifest(json);
  if (planned.status !== 'ok') {
    throw new Error(`Refusing to upload: the next manifest would not read back (${describeParse(planned)})`);
  }

  if (differs(next, prev)) await uploadAndCommit(pass, prev, next, jobs);
  return finishPass(pass, { sweepOwed, sharedContent: selection.sharedContent });
}

const describeParse = (r: ReturnType<typeof parseManifest>): string => (r.status === 'invalid' ? r.reason : r.status);

/**
 * The next manifest's file list — the previous entries, with each candidate's
 * replaced by a carried, kept, or new entry — and an upload job per new one.
 */
async function planFiles(
  pass: Pass,
  prev: Manifest | undefined,
  candidates: Iterable<Candidate>,
): Promise<{ files: ManifestFile[]; jobs: UploadJob[] }> {
  const entries = new Map<string, ManifestFile>((prev?.files ?? []).map((f) => [entryKey(f), f]));
  const jobs = new Map<string, UploadJob>();
  for (const c of candidates) {
    pass.opts.signal?.throwIfAborted();
    const p = entries.get(c.key);
    let decision: Decision;
    try {
      decision = c.source.kind === 'disk' ? await diffDisk(c.source.path, p) : diffMemory(c.source, p);
    } catch (err) {
      if (!(err instanceof SkipFile)) throw err;
      pass.result.skipped.push({ relPath: c.relPath, agent: c.agent, reason: err.reason });
      continue;
    }
    if (decision.kind === 'keep') continue;
    if (decision.kind === 'carry') {
      entries.set(c.key, { ...p!, mtimeMs: manifestMtime(decision.mtimeMs) });
      continue;
    }
    const ranges = segmentRanges(decision.plan, decision.size).map((r) => ({ ...r, id: newSegmentId() }));
    const base = decision.plan.kind === 'append' ? p!.segments : [];
    const entry: ManifestFile = {
      agent: c.agent,
      root: c.root.name,
      relPath: c.relPath,
      size: decision.size,
      mtimeMs: manifestMtime(decision.mtimeMs),
      sha256: PLACEHOLDER_SHA256,
      segments: [...base, ...ranges.map((r) => ({ id: r.id, size: r.end - r.start, sha256: PLACEHOLDER_SHA256 }))],
    };
    entries.set(c.key, entry);
    jobs.set(c.key, {
      key: c.key,
      candidate: c,
      prev: p,
      entry,
      size: decision.size,
      sourceMtimeMs: decision.mtimeMs,
      hash: decision.hash,
      base,
      ranges,
      uploadedIds: [],
    });
  }

  const { kept, dropped } = dropCollisions([...entries.values()]);
  for (const f of dropped) {
    jobs.delete(entryKey(f));
    pass.result.skipped.push({ relPath: f.relPath, agent: f.agent, reason: 'path-collision' });
  }
  return { files: kept, jobs: [...jobs.values()] };
}

/** A manifest mtime is never negative (a reader refuses it); a file dated before 1970 records 0. */
const manifestMtime = (mtimeMs: number): number => (isPreEpochMtime(mtimeMs) ? 0 : mtimeMs);

/**
 * Upload the jobs' segments, then commit the manifest. When a segment PUT
 * fails for good, the files whose segments all landed are committed anyway
 * and the error is rethrown. An abort before the manifest PUT commits
 * nothing. A failed manifest PUT leaves the previous manifest in place.
 */
async function uploadAndCommit(
  pass: Pass,
  prev: Manifest | undefined,
  next: Manifest,
  jobs: UploadJob[],
): Promise<void> {
  const { opts, store, now } = pass;
  const { state } = store;
  state.interrupted = true;
  store.save();

  const { orphans, restore, failure } = await uploadAll(pass, jobs);
  for (const job of restore) {
    const i = next.files.indexOf(job.entry);
    if (i < 0) continue;
    if (job.prev) next.files[i] = job.prev;
    else next.files.splice(i, 1);
  }
  // A PUT that failed may still have landed under an id not recorded here:
  // the sweep that `interrupted` owes the next pass finds it.
  if (failure && opts.signal?.aborted) throw opts.signal.reason;
  if (!differs(next, prev)) {
    state.gc = retireSegments(state.gc, orphans, new Set(manifestSegmentIds(prev)), now);
    if (!failure) state.interrupted = false;
    store.save();
    if (failure) throw failure.error;
    return;
  }

  opts.signal?.throwIfAborted();
  const sealed = seal(opts.keys.encKey, Buffer.from(JSON.stringify(next), 'utf8'), manifestAad(pass.machineId));
  if (sealed.length > manifestLimit(opts)) throw new ManifestTooLargeError(sealed.length, manifestLimit(opts));
  const check = parseManifest(open(opts.keys.encKey, sealed, manifestAad(pass.machineId)).toString('utf8'));
  if (check.status !== 'ok' || !isDeepStrictEqual(check.manifest, next)) {
    throw new Error(`Refusing to commit a manifest that does not read back: ${describeParse(check)}`);
  }
  state.pendingSeq = next.seq;
  store.save();
  const put = await opts.client.putObject(manifestKey(pass.machineId), sealed);
  pass.result.bytesUploaded += sealed.length;

  const nextIds = new Set(manifestSegmentIds(next));
  state.gc = retireSegments(state.gc, [...manifestSegmentIds(prev), ...orphans], nextIds, now);
  state.manifest = next;
  if (put.status === 'ok' && put.etag) state.etag = put.etag;
  else delete state.etag;
  state.interrupted = failure !== undefined;
  delete state.pendingSeq;
  store.save();
  pass.result.status = 'pushed';
  pass.result.seq = next.seq;
  if (failure) throw failure.error;
}

/** Refresh the shared-file cache, collect segments, and save the state. */
async function finishPass(
  pass: Pass,
  opts: { sweepOwed: boolean; sharedContent: ReadonlyMap<string, string> },
): Promise<PushResult> {
  const { now } = pass;
  const { state } = pass.store;
  state.sharedCache = sharedCacheFor(state.manifest, state.sharedCache, opts.sharedContent);
  if (!pass.opts.signal?.aborted) {
    pass.result.segmentsDeleted = await collectGarbage(pass.opts.client, pass.machineId, state, {
      now,
      // Reached only after fetchOwnManifest asserted this install's nonce (or found no manifest).
      nonceVerified: true,
      sweep: opts.sweepOwed || state.lastSweepAt === undefined || now - state.lastSweepAt >= GC_GRACE_MS,
      sweepOwed: opts.sweepOwed,
      signal: pass.opts.signal,
    });
  }
  pass.store.save();
  return pass.result;
}

/**
 * Whether `next` says anything `prev` does not (ignoring `seq` and
 * `writtenAt`). Without a previous manifest, an empty one is not worth writing.
 */
function differs(next: Manifest, prev: Manifest | undefined): boolean {
  if (!prev) return next.files.length > 0 || next.projects.length > 0;
  return (
    !isDeepStrictEqual(next.files, prev.files) ||
    !isDeepStrictEqual(next.projects, prev.projects) ||
    !isDeepStrictEqual(next.machine, prev.machine)
  );
}

/** The cached plaintext of every shared file `manifest` lists whose content is known and matches its entry. */
function sharedCacheFor(
  manifest: Manifest | undefined,
  old: UploadState['sharedCache'],
  known: ReadonlyMap<string, string>,
): UploadState['sharedCache'] {
  const out: UploadState['sharedCache'] = {};
  for (const f of manifest?.files ?? []) {
    const key = entryKey(f);
    for (const content of [known.get(key), old[key]?.content]) {
      if (content !== undefined && sha256Hex(Buffer.from(content, 'utf8')) === f.sha256) {
        out[key] = { sha256: f.sha256, content };
        break;
      }
    }
  }
  return out;
}

/**
 * This machine's remote manifest, or undefined on a clean first push. Uses
 * the cached copy when the ETag still matches. Throws on anything that is not
 * a readable manifest of this install or a genuine first push:
 *
 * - a 404 after this state recorded a manifest;
 * - another install's nonce;
 * - a manifest that moved on from the one this state recorded, other than to
 *   this install's own pending commit. `machine.json` (id and nonce) travels
 *   with a copied state dir, so a clone is only told apart by pushes that
 *   this state never made.
 */
async function fetchOwnManifest(
  client: S3Client,
  keys: SyncKeys,
  machine: { id: string; installNonce: string },
  state: UploadState,
): Promise<Manifest | undefined> {
  const keyId = keysFingerprint(keys);
  const conditional = state.manifest && state.etag && state.keyId === keyId ? state.etag : undefined;
  const res = await client.getObject(manifestKey(machine.id), {
    ifNoneMatch: conditional,
    maxBytes: MAX_MANIFEST_BYTES,
  });
  if (res.status === 'not-modified') {
    if (!conditional || !state.manifest) throw new Error('Unexpected 304 for an unconditional manifest read');
    assertOwnNonce(state.manifest, machine);
    return state.manifest;
  }
  if (res.status === 'not-found') {
    if (state.manifest) throw new ManifestMissingError();
    state.keyId = keyId;
    return undefined;
  }
  let plaintext: Buffer;
  try {
    plaintext = open(keys.encKey, res.body, manifestAad(machine.id));
  } catch (err) {
    if (err instanceof EnvelopeAuthError) throw new ManifestUnreadableError('auth');
    throw err;
  }
  const parsed = parseManifest(plaintext.toString('utf8'));
  if (parsed.status !== 'ok') throw new ManifestUnreadableError(parsed.status);
  const remote = parsed.manifest;
  if (remote.machine.id !== machine.id) throw new ManifestUnreadableError('invalid');
  assertOwnNonce(remote, machine);
  const known = state.manifest;
  if (known) {
    const ownPending = state.pendingSeq !== undefined && remote.seq === state.pendingSeq;
    const asRecorded = remote.seq === known.seq && isDeepStrictEqual(remote, known);
    if (!ownPending && !asRecorded) throw new ClonedStateDirError();
  }
  if (res.etag) state.etag = res.etag;
  else delete state.etag;
  state.keyId = keyId;
  return remote;
}

/** Identifies the keys without revealing them: a hash of the encryption key under a fixed label. */
function keysFingerprint(keys: SyncKeys): string {
  return createHash('sha256').update('claudescope-upload-state-key\0').update(keys.encKey).digest('hex');
}

/** Throws {@link ClonedStateDirError} unless `manifest` carries this install's nonce. */
function assertOwnNonce(manifest: Manifest, machine: { installNonce: string }): void {
  if (manifest.machine.installNonce !== machine.installNonce) throw new ClonedStateDirError();
}

type Decision =
  | { kind: 'keep' }
  | { kind: 'carry'; mtimeMs: number }
  | { kind: 'upload'; plan: FilePlan; size: number; mtimeMs: number; hash: Hash };

/**
 * Decide what to do with a file on disk. Reads only the previously uploaded
 * prefix (to check it still matches); the bytes to upload are read later,
 * up to the size stat'ed here.
 */
async function diffDisk(path: string, prev: ManifestFile | undefined): Promise<Decision> {
  const fh = await fsStep(() => openFile(path, 'r'));
  try {
    const st = await fsStep(() => fh.stat());
    if (!st.isFile()) throw new SkipFile('unreadable');
    // A pre-1970 mtime is recorded as 0, so it can't tell an edit apart: read the file.
    if (prev && !isPreEpochMtime(st.mtimeMs) && isUnchanged(prev, st)) return { kind: 'keep' };
    const hash = createHash('sha256');
    let prefixSha256: string | undefined;
    if (prev && st.size >= prev.size) {
      for (let pos = 0; pos < prev.size; pos += HASH_CHUNK_BYTES) {
        const buf = await readExact(fh, pos, Math.min(HASH_CHUNK_BYTES, prev.size - pos));
        hash.update(buf);
      }
      prefixSha256 = hash.copy().digest('hex');
      await assertNotRewound(path, st.size, st.mtimeMs);
    }
    const plan = planFile(prev, { size: st.size, prefixSha256 });
    if (plan.kind === 'carry') return { kind: 'carry', mtimeMs: st.mtimeMs };
    return {
      kind: 'upload',
      plan,
      size: st.size,
      mtimeMs: st.mtimeMs,
      hash: plan.kind === 'append' ? hash : createHash('sha256'),
    };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** The same decision for a filtered shared file held in memory. */
function diffMemory(source: { bytes: Buffer; mtimeMs: number }, prev: ManifestFile | undefined): Decision {
  const { bytes, mtimeMs } = source;
  const prefixSha256 = prev && bytes.length >= prev.size ? sha256Hex(bytes.subarray(0, prev.size)) : undefined;
  const plan = planFile(prev, { size: bytes.length, prefixSha256 });
  // Same bytes: keep the entry as it is. A new mtime alone would only tell
  // the bucket when a project that is not uploaded was last active.
  if (plan.kind === 'carry') return { kind: 'keep' };
  const hash = createHash('sha256');
  if (plan.kind === 'append') hash.update(bytes.subarray(0, plan.offset));
  return { kind: 'upload', plan, size: bytes.length, mtimeMs, hash };
}

/** Run a filesystem step; any failure means the file is skipped this push. */
async function fsStep<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    throw new SkipFile('unreadable');
  }
}

async function readExact(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  for (let off = 0; off < length; ) {
    const { bytesRead } = await fsStep(() => fh.read(buf, off, length - off, position + off));
    if (bytesRead === 0) throw new SkipFile('changed-while-reading');
    off += bytesRead;
  }
  return buf;
}

/** Skip a file that shrank below what was read, or whose mtime went backwards, meanwhile. */
async function assertNotRewound(path: string, size: number, mtimeMs: number): Promise<void> {
  const after = await fsStep(() => stat(path));
  if (after.size < size || after.mtimeMs < mtimeMs) throw new SkipFile('changed-while-reading');
}

function nextProjects(prev: Manifest | undefined, opted: string[], withEntries: Set<string>): Manifest['projects'] {
  const out: Manifest['projects'] = (prev?.projects ?? []).map((p) => ({ cwd: p.cwd }));
  const listed = new Set(out.map((p) => p.cwd));
  for (const cwd of opted) {
    if (!listed.has(cwd) && withEntries.has(cwd)) {
      listed.add(cwd);
      out.push({ cwd });
    }
  }
  return out;
}

/**
 * Upload every job's segments, {@link UPLOAD_CONCURRENCY} files at a time.
 * A failure that is not a skipped file stops new uploads and waits for the
 * ones in flight. Returns the jobs whose entries must go back to their
 * previous state (skipped or unfinished), the segments those jobs had
 * already uploaded, and the failure, if any.
 */
async function uploadAll(
  pass: Pass,
  jobs: UploadJob[],
): Promise<{ orphans: string[]; restore: UploadJob[]; failure: { error: unknown } | undefined }> {
  const orphans: string[] = [];
  const restore: UploadJob[] = [];
  const { result } = pass;
  let failure: { error: unknown } | undefined;
  let nextJob = 0;
  const worker = async (): Promise<void> => {
    while (nextJob < jobs.length) {
      const job = jobs[nextJob++]!;
      if (failure) {
        restore.push(job);
        continue;
      }
      try {
        pass.opts.signal?.throwIfAborted();
        await uploadJob(pass, job);
        if (job.ranges.length > 0) result.filesUploaded++;
      } catch (err) {
        orphans.push(...job.uploadedIds);
        restore.push(job);
        if (err instanceof SkipFile) {
          result.skipped.push({ relPath: job.candidate.relPath, agent: job.candidate.agent, reason: err.reason });
        } else {
          failure ??= { error: err };
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, jobs.length) }, worker));
  return { orphans, restore, failure };
}

async function uploadJob(pass: Pass, job: UploadJob): Promise<void> {
  const { source } = job.candidate;
  const diskPath = source.kind === 'disk' && job.ranges.length > 0 ? source.path : undefined;
  const fh = diskPath !== undefined ? await fsStep(() => openFile(diskPath, 'r')) : undefined;
  const uploaded: ManifestSegment[] = [];
  try {
    for (const r of job.ranges) {
      const bytes =
        source.kind === 'memory'
          ? source.bytes.subarray(r.start, r.end)
          : await readExact(fh!, r.start, r.end - r.start);
      job.hash.update(bytes);
      const id = await putSegment(pass, bytes, r.id, r.index);
      job.uploadedIds.push(id);
      uploaded.push({ id, size: bytes.length, sha256: sha256Hex(bytes) });
    }
  } finally {
    await fh?.close().catch(() => undefined);
  }
  if (diskPath !== undefined) await assertNotRewound(diskPath, job.size, job.sourceMtimeMs);
  job.entry.segments = [...job.base, ...uploaded];
  job.entry.sha256 = job.hash.digest('hex');
}

/**
 * PUT one sealed segment under a fresh id; a taken id gets a new one and a
 * re-seal. Returns the id used. When an attempt's response was lost and the
 * retry finds the key taken, a HEAD showing the sealed length means the lost
 * attempt landed, so the id is kept instead of orphaning that object.
 */
async function putSegment(pass: Pass, bytes: Buffer, firstId: string, index: number): Promise<string> {
  const { client, keys, signal } = pass.opts;
  let id = firstId;
  const landed = (sealed: Buffer): string => {
    pass.result.segmentsUploaded++;
    pass.result.bytesUploaded += sealed.length;
    return id;
  };
  for (let attempt = 0; attempt < SEGMENT_ID_ATTEMPTS; attempt++) {
    const key = segmentKey(pass.machineId, id);
    const sealed = seal(keys.encKey, bytes, segmentAad(pass.machineId, id, index));
    let threw = false;
    for (let tries = 1; ; tries++) {
      signal?.throwIfAborted();
      let put;
      try {
        put = await client.putObject(key, sealed, { ifNoneMatch: '*', timeoutMs: SEGMENT_PUT_TIMEOUT_MS });
      } catch (err) {
        if (tries >= SEGMENT_PUT_ATTEMPTS) throw err;
        threw = true;
        continue;
      }
      if (put.status === 'ok') return landed(sealed);
      if (threw) {
        signal?.throwIfAborted();
        const head = await client.headObject(key);
        if (head.status === 'ok' && head.size === sealed.length) return landed(sealed);
      }
      break;
    }
    id = newSegmentId();
  }
  throw new Error(`No free segment id after ${SEGMENT_ID_ATTEMPTS} attempts`);
}

/**
 * Delete segments the current manifest no longer references once they are
 * due (two sightings, past the grace period). An orphan sweep lists this
 * machine's own `seg/` prefix when one is owed or a day has passed. A failed
 * list or delete, or an abort, only postpones collection.
 */
async function collectGarbage(
  client: S3Client,
  machineId: string,
  state: UploadState,
  opts: { now: number; nonceVerified: boolean; sweep: boolean; sweepOwed: boolean; signal: AbortSignal | undefined },
): Promise<number> {
  const { now } = opts;
  let listed: string[] | undefined;
  if (opts.sweep) {
    const prefix = `${machinePrefix(machineId)}seg/`;
    try {
      const ids: string[] = [];
      for await (const page of client.listObjects(prefix)) {
        for (const o of page.objects) if (o.key.startsWith(prefix)) ids.push(o.key.slice(prefix.length));
        opts.signal?.throwIfAborted();
      }
      listed = ids;
      state.lastSweepAt = now;
      state.interrupted = false;
    } catch {
      if (opts.sweepOwed) state.interrupted = true;
    }
  }
  const referenced = new Set(manifestSegmentIds(state.manifest));
  state.gc = observePass(state.gc, referenced, now, listed);
  const due = dueForDeletion(state.gc, referenced, now, { nonceVerified: opts.nonceVerified });
  const deleted: string[] = [];
  for (const id of due) {
    if (opts.signal?.aborted) break;
    try {
      await client.deleteObject(segmentKey(machineId, id));
      deleted.push(id);
    } catch {
      /* left for the next pass */
    }
  }
  state.gc = forgetDeleted(state.gc, deleted);
  return deleted.length;
}
