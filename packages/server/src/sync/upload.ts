import { createHash, type Hash } from 'node:crypto';
import { open as openFile, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { localMachine } from '../machine.js';
import { isPreEpochMtime } from '../util/mtime.js';
import { ENVELOPE_OVERHEAD, EnvelopeAuthError, open, seal, type SyncKeys } from './envelope.js';
import {
  MAX_MANIFEST_BYTES,
  machinePrefix,
  manifestAad,
  manifestKey,
  manifestVersions,
  newSegmentId,
  parseManifest,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
  type ManifestSegment,
} from './format.js';
import { sha256Hex, type S3Client } from './s3.js';
import { packSegment } from './segment.js';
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
  target: { endpoint: string; bucket: string };
  projects: readonly string[];
  compress: boolean;
  now?: () => number;
  signal?: AbortSignal;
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
  seq: number;
  filesUploaded: number;
  segmentsUploaded: number;
  bytesUploaded: number;
  segmentsDeleted: number;
  skipped: SkippedFile[];
}

export class ClonedStateDirError extends Error {
  constructor() {
    super(
      "This machine's sync manifest was written by another install with the same machine id " +
        '(a copied ~/.claudescope?); refusing to push over it',
    );
    this.name = 'ClonedStateDirError';
  }
}

export class ManifestMissingError extends Error {
  constructor() {
    super(
      "This machine's sync manifest is missing from the bucket although it pushed there before " +
        '(wrong bucket, or the manifest was deleted); refusing to push so the uploaded history is kept',
    );
    this.name = 'ManifestMissingError';
  }
}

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

export class PushCancelledError extends Error {
  constructor() {
    super("The sync push was cancelled because this machine's uploads are being purged");
    this.name = 'PushCancelledError';
  }
}

export class ManifestTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    limit: number = MAX_MANIFEST_BYTES,
  ) {
    super(`The sync manifest would be ${bytes} bytes, over the ${limit}-byte limit; nothing was uploaded`);
    this.name = 'ManifestTooLargeError';
  }
}

const UPLOAD_CONCURRENCY = 4;
const SEGMENT_ID_ATTEMPTS = 5;
const SEGMENT_PUT_ATTEMPTS = 2;
const SEGMENT_PUT_TIMEOUT_MS = 5 * 60 * 1000;
const HASH_CHUNK_BYTES = 1024 * 1024;
const PLACEHOLDER_SHA256 = '0'.repeat(64);

interface QueuedPush {
  opts: PushOptions;
  signals: AbortSignal[];
  promise: Promise<PushResult>;
  cancelled?: boolean;
}

const queues = new Map<string, { running?: Promise<unknown>; waiting?: QueuedPush }>();

export function pushOnce(opts: PushOptions): Promise<PushResult> {
  const key = uploadStatePath(opts.target, localMachine().id);
  let queue = queues.get(key);
  if (!queue) queues.set(key, (queue = {}));
  const { running, waiting } = queue;
  if (waiting) {
    const { projects, client, keys, compress } = opts;
    waiting.opts = { ...waiting.opts, projects, client, keys, compress };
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
  keys: SyncKeys;
  target: { endpoint: string; bucket: string };
  signal?: AbortSignal;
}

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
  entry: ManifestFile;
  size: number;
  sourceMtimeMs: number;
  hash: Hash;
  base: ManifestSegment[];
  ranges: { index: number; start: number; end: number; id: string }[];
  uploadedIds: string[];
}

class SkipFile extends Error {
  constructor(readonly reason: PushSkipReason) {
    super(reason);
  }
}

const manifestSegmentIds = (m: Manifest | undefined): string[] =>
  m?.files.flatMap((f) => f.segments.map((s) => s.id)) ?? [];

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

interface Pass {
  opts: PushOptions;
  machineId: string;
  now: number;
  store: StateStore;
  result: PushResult;
}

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
    ...manifestVersions(files),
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
      segments: [
        ...base,
        ...ranges.map(
          (r): ManifestSegment => ({
            id: r.id,
            size: r.end - r.start,
            sha256: PLACEHOLDER_SHA256,
            // The size check before the upload must not come out below the final manifest.
            ...(pass.opts.compress ? { compression: 'gzip' } : {}),
          }),
        ),
      ],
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

const manifestMtime = (mtimeMs: number): number => (isPreEpochMtime(mtimeMs) ? 0 : mtimeMs);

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
  // A failed PUT may still have reached the bucket.
  if (failure && opts.signal?.aborted) throw opts.signal.reason;
  if (!differs(next, prev)) {
    state.gc = retireSegments(state.gc, orphans, new Set(manifestSegmentIds(prev)), now);
    if (!failure) state.interrupted = false;
    store.save();
    if (failure) throw failure.error;
    return;
  }

  opts.signal?.throwIfAborted();
  Object.assign(next, manifestVersions(next.files));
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
      nonceVerified: true,
      sweep: opts.sweepOwed || state.lastSweepAt === undefined || now - state.lastSweepAt >= GC_GRACE_MS,
      sweepOwed: opts.sweepOwed,
      signal: pass.opts.signal,
    });
  }
  pass.store.save();
  return pass.result;
}

function differs(next: Manifest, prev: Manifest | undefined): boolean {
  if (!prev) return next.files.length > 0 || next.projects.length > 0;
  return (
    !isDeepStrictEqual(next.files, prev.files) ||
    !isDeepStrictEqual(next.projects, prev.projects) ||
    !isDeepStrictEqual(next.machine, prev.machine)
  );
}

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

function keysFingerprint(keys: SyncKeys): string {
  return createHash('sha256').update('claudescope-upload-state-key\0').update(keys.encKey).digest('hex');
}

function assertOwnNonce(manifest: Manifest, machine: { installNonce: string }): void {
  if (manifest.machine.installNonce !== machine.installNonce) throw new ClonedStateDirError();
}

type Decision =
  | { kind: 'keep' }
  | { kind: 'carry'; mtimeMs: number }
  | { kind: 'upload'; plan: FilePlan; size: number; mtimeMs: number; hash: Hash };

async function diffDisk(path: string, prev: ManifestFile | undefined): Promise<Decision> {
  const fh = await fsStep(() => openFile(path, 'r'));
  try {
    const st = await fsStep(() => fh.stat());
    if (!st.isFile()) throw new SkipFile('unreadable');
    // Clamped timestamps cannot distinguish edits to files dated before 1970.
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

function diffMemory(source: { bytes: Buffer; mtimeMs: number }, prev: ManifestFile | undefined): Decision {
  const { bytes, mtimeMs } = source;
  const prefixSha256 = prev && bytes.length >= prev.size ? sha256Hex(bytes.subarray(0, prev.size)) : undefined;
  const plan = planFile(prev, { size: bytes.length, prefixSha256 });
  if (plan.kind === 'carry') return { kind: 'keep' };
  const hash = createHash('sha256');
  if (plan.kind === 'append') hash.update(bytes.subarray(0, plan.offset));
  return { kind: 'upload', plan, size: bytes.length, mtimeMs, hash };
}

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
      const { body, compression } = await packSegment(bytes, pass.opts.compress);
      const id = await putSegment(pass, body, r.id, r.index);
      job.uploadedIds.push(id);
      uploaded.push({ id, size: bytes.length, sha256: sha256Hex(bytes), ...(compression ? { compression } : {}) });
    }
  } finally {
    await fh?.close().catch(() => undefined);
  }
  if (diskPath !== undefined) await assertNotRewound(diskPath, job.size, job.sourceMtimeMs);
  job.entry.segments = [...job.base, ...uploaded];
  job.entry.sha256 = job.hash.digest('hex');
}

async function putSegment(pass: Pass, body: Buffer, firstId: string, index: number): Promise<string> {
  const { client, keys, signal } = pass.opts;
  let id = firstId;
  const landed = (sealed: Buffer): string => {
    pass.result.segmentsUploaded++;
    pass.result.bytesUploaded += sealed.length;
    return id;
  };
  for (let attempt = 0; attempt < SEGMENT_ID_ATTEMPTS; attempt++) {
    const key = segmentKey(pass.machineId, id);
    const sealed = seal(keys.encKey, body, segmentAad(pass.machineId, id, index));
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
    } catch {}
  }
  state.gc = forgetDeleted(state.gc, deleted);
  return deleted.length;
}
