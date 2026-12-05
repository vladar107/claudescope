/**
 * Sync download: make every other machine's mirror match its latest manifest.
 *
 * A pass lists `v1/machines/` and pulls each machine in turn: a conditional
 * manifest GET, then every file whose mirror copy differs, assembled in
 * staging and renamed into place as it verifies. Nothing is created for a
 * machine before its manifest decrypts and validates, and nothing is pruned
 * unless every file of that manifest landed. The commit point is the state
 * file's `seq` and ETag, written after the prune, so a crash anywhere before
 * leaves the next pass to fetch the manifest again. Machines that vanished
 * from the bucket are reported, never deleted.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MIRROR_DIR } from '../config.js';
import { readMirrorMachine } from '../machine.js';
import { ENVELOPE_OVERHEAD, EnvelopeAuthError, open, type SyncKeys } from './envelope.js';
import {
  MACHINES_PREFIX,
  MAX_MANIFEST_BYTES,
  MAX_SEGMENT_BYTES,
  isMachineId,
  manifestAad,
  manifestKey,
  parseManifest,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
} from './format.js';
import {
  MirrorHashMismatchError,
  StagedFile,
  SyncStateBook,
  assertMachineDirSafe,
  clearStaging,
  commitStaged,
  ensureMachineDir,
  ensureStaging,
  freeBytes,
  mirrorKey,
  mirrorPath,
  pruneMirror,
  readSyncState,
  readerFingerprint,
  resolveTarget,
  setMtime,
  statMatches,
  sweepTempFiles,
  syncedRoots,
  writeMachineFile,
  type KnownRoots,
  type MirrorFileState,
  type SyncState,
} from './mirror-fs.js';
import { sha256Hex, type S3Client } from './s3.js';

const FILE_CONCURRENCY = 4;
const MAX_SEALED_SEGMENT_BYTES = MAX_SEGMENT_BYTES + ENVELOPE_OVERHEAD;
/** Free space a pull leaves alone on the mirror's filesystem. */
const DISK_MARGIN_BYTES = 256 * 1024 * 1024;

/**
 * A call made while a pass is running joins that pass: its own options,
 * `signal` included, are ignored.
 */
export interface PullOptions {
  client: S3Client;
  keys: SyncKeys;
  localMachineId: string;
  /** Machine ids this pass neither fetches nor reports, e.g. forgotten machines. */
  exclude?: ReadonlySet<string>;
  /** Defaults to {@link MIRROR_DIR}. */
  mirrorDir?: string;
  /**
   * Checked between calls (before every S3 call and every rename), so a GET
   * already in flight runs to the client's timeout.
   */
  signal?: AbortSignal;
  /** Test seam: free bytes on the filesystem holding a path (default `statfs`). */
  freeBytes?: (path: string) => Promise<number>;
}

export type SkipReason =
  | 'no-manifest'
  | 'manifest-fetch'
  | 'decrypt'
  | 'invalid'
  | 'too-new'
  | 'rollback'
  | 'segment-fetch'
  | 'hash-mismatch'
  | 'write'
  | 'disk-space'
  | 'aborted';

export interface PullCounts {
  /** Files renamed into the mirror. */
  filesWritten: number;
  /** Sealed bytes received: manifests and segments. */
  bytesDownloaded: number;
  filesPruned: number;
  /** Manifest files for an agent or root this reader does not sync (a newer writer). */
  filesIgnored: number;
}

export interface MachinePullReport {
  machineId: string;
  /** `absent`: mirrored here, no longer in the bucket. Its mirror is kept. */
  status: 'updated' | 'unchanged' | 'skipped' | 'absent';
  reason?: SkipReason;
  detail?: string;
  /** With `too-new`. */
  minReaderVersion?: number;
  /** With `rollback`: the last applied `seq` and the lower one the bucket served. */
  storedSeq?: number;
  manifestSeq?: number;
  counts: PullCounts;
}

export type PullResult =
  /** The machine list could not be read; nothing was touched. */
  | { status: 'failed'; error: string; cause?: unknown }
  /** `invalidPrefixes` counts listed prefixes that are no machine id and were never touched. */
  | { status: 'done'; machines: MachinePullReport[]; invalidPrefixes: number };

let inFlight: Promise<PullResult> | undefined;

/**
 * Pull every other machine's latest manifest into the mirror. A call made
 * while a pass is running returns that pass (see {@link PullOptions}).
 */
export function pullAll(opts: PullOptions): Promise<PullResult> {
  inFlight ??= runPull(opts).finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

interface PullContext {
  client: S3Client;
  keys: SyncKeys;
  mirrorDir: string;
  known: KnownRoots;
  fingerprint: string;
  signal: AbortSignal | undefined;
  freeBytes: (path: string) => Promise<number>;
}

async function runPull(opts: PullOptions): Promise<PullResult> {
  const mirrorDir = opts.mirrorDir ?? MIRROR_DIR;
  if (opts.signal?.aborted) return { status: 'failed', error: 'aborted' };
  const listed = new Set<string>();
  let invalidPrefixes = 0;
  try {
    for await (const page of opts.client.listObjects(MACHINES_PREFIX, { delimiter: '/' })) {
      for (const prefix of page.commonPrefixes) {
        const id =
          prefix.startsWith(MACHINES_PREFIX) && prefix.endsWith('/') ? prefix.slice(MACHINES_PREFIX.length, -1) : '';
        if (isMachineId(id)) listed.add(id);
        else invalidPrefixes++;
      }
      if (opts.signal?.aborted) return { status: 'failed', error: 'aborted' };
    }
  } catch (err) {
    return { status: 'failed', error: errorText(err), cause: err };
  }

  const known = syncedRoots();
  const ctx: PullContext = {
    client: opts.client,
    keys: opts.keys,
    mirrorDir,
    known,
    fingerprint: readerFingerprint(known),
    signal: opts.signal,
    freeBytes: opts.freeBytes ?? freeBytes,
  };
  const machines: MachinePullReport[] = [];
  const skipped = (id: string) => id === opts.localMachineId || opts.exclude?.has(id) === true;
  for (const id of listed) {
    if (!skipped(id)) machines.push(await new MachinePull(ctx, id).run());
  }
  for (const id of await mirroredMachines(mirrorDir)) {
    if (!listed.has(id) && !skipped(id)) {
      machines.push({ machineId: id, status: 'absent', counts: zeroCounts() });
    }
  }
  return { status: 'done', machines, invalidPrefixes };
}

async function mirroredMachines(mirrorDir: string): Promise<string[]> {
  try {
    const entries = await readdir(mirrorDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && isMachineId(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

function zeroCounts(): PullCounts {
  return { filesWritten: 0, bytesDownloaded: 0, filesPruned: 0, filesIgnored: 0 };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Ends a machine's pass with a reason. */
class Skip extends Error {
  constructor(
    readonly reason: SkipReason,
    detail: string,
    readonly extra: Pick<MachinePullReport, 'minReaderVersion' | 'storedSeq' | 'manifestSeq'> = {},
  ) {
    super(detail);
  }
}

class PullAborted extends Error {}

/** A segment the manifest names is gone (an uploader rewrote the file since). */
class SegmentMissing extends Error {}

function isPerFileFailure(err: unknown): boolean {
  if (err instanceof MirrorHashMismatchError) return true;
  return err instanceof Skip && (err.reason === 'hash-mismatch' || err.reason === 'decrypt');
}

function toSkip(err: unknown): Skip {
  if (err instanceof Skip) return err;
  if (err instanceof PullAborted) return new Skip('aborted', 'the pull was aborted');
  if (err instanceof MirrorHashMismatchError) return new Skip('hash-mismatch', err.message);
  return new Skip('write', errorText(err));
}

/** `digest` is the plaintext's sha256: with `seq`, it tells a changed manifest from a refetched one. */
type FetchedManifest = { manifest: Manifest; etag: string | null; digest: string };

interface WorkItem {
  file: ManifestFile;
  key: string;
  /** Set for a tail-append: the recorded mirror copy whose bytes come first. */
  prefix?: MirrorFileState;
}

interface Deferred {
  file: ManifestFile;
  key: string;
  staged: string;
}

/**
 * Run `fn` over `items`, at most `limit` at a time, until `fn` returns
 * false: then no lane starts another item. `fn` must not reject.
 */
async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<boolean>,
): Promise<void> {
  let next = 0;
  let stopped = false;
  const lane = async () => {
    while (!stopped && next < items.length) {
      if (!(await fn(items[next++]!))) stopped = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

function segmentIds(file: ManifestFile): string[] {
  return file.segments.map((s) => s.id);
}

/** One machine's pass: its counts, its state book, and the staging dir it clears on exit. */
class MachinePull {
  readonly counts = zeroCounts();
  readonly machineDir: string;
  #dirSafe = false;
  #book: SyncStateBook | undefined;

  constructor(
    private readonly ctx: PullContext,
    readonly machineId: string,
  ) {
    this.machineDir = join(ctx.mirrorDir, machineId);
  }

  async run(): Promise<MachinePullReport> {
    try {
      const status = await this.#pull();
      return { machineId: this.machineId, status, counts: this.counts };
    } catch (err) {
      const skip = toSkip(err);
      await this.#book?.flush().catch(() => undefined);
      return {
        machineId: this.machineId,
        status: 'skipped',
        reason: skip.reason,
        detail: skip.message,
        ...skip.extra,
        counts: this.counts,
      };
    } finally {
      if (this.#dirSafe) await clearStaging(this.machineDir).catch(() => undefined);
    }
  }

  #checkAbort(): void {
    if (this.ctx.signal?.aborted) throw new PullAborted();
  }

  async #pull(): Promise<'updated' | 'unchanged'> {
    await assertMachineDirSafe(this.ctx.mirrorDir, this.machineId);
    this.#dirSafe = true;
    await clearStaging(this.machineDir);
    await sweepTempFiles(this.machineDir);
    const state = await readSyncState(this.machineDir, this.ctx.fingerprint);

    let fetched = await this.#fetchManifest(state.etag ?? undefined);
    if (fetched === 'not-modified') {
      if (await this.#intact(state)) return 'unchanged';
      fetched = await this.#fetchManifest(undefined);
      if (fetched === 'not-modified') throw new Skip('manifest-fetch', 'an unconditional manifest GET answered 304');
    }
    this.#checkSeq(state, fetched.manifest);

    // Batches flushed before the commit must not carry an ETag: a crash then refetches the manifest.
    state.etag = null;
    const book = (this.#book = new SyncStateBook(this.machineDir, state));
    let refetched = false;
    for (;;) {
      if (!(await this.#apply(fetched, book))) {
        return this.counts.filesWritten + this.counts.filesPruned > 0 ? 'updated' : 'unchanged';
      }
      // A segment 404: the uploader may have rewritten the file since this manifest.
      if (refetched) throw new Skip('segment-fetch', 'a segment is missing after refetching the manifest');
      refetched = true;
      const again = await this.#fetchManifest(undefined);
      if (
        again === 'not-modified' ||
        (again.manifest.seq === fetched.manifest.seq && again.digest === fetched.digest)
      ) {
        throw new Skip('segment-fetch', 'a segment is missing and the manifest has not changed');
      }
      this.#checkSeq(state, again.manifest);
      fetched = again;
    }
  }

  #checkSeq(state: SyncState, manifest: Manifest): void {
    if (state.seq !== null && manifest.seq < state.seq) {
      throw new Skip('rollback', `manifest seq ${manifest.seq} is below the applied ${state.seq}`, {
        storedSeq: state.seq,
        manifestSeq: manifest.seq,
      });
    }
  }

  /** Whether a 304 can be trusted: `machine.json` and every recorded file are as last written. */
  async #intact(state: SyncState): Promise<boolean> {
    if (!readMirrorMachine(this.machineDir, this.machineId)) return false;
    for (const entry of Object.values(state.files)) {
      if (!(await statMatches(mirrorPath(this.machineDir, entry), entry))) return false;
    }
    return true;
  }

  async #fetchManifest(etag: string | undefined): Promise<FetchedManifest | 'not-modified'> {
    this.#checkAbort();
    let res;
    try {
      res = await this.ctx.client.getObject(manifestKey(this.machineId), {
        ifNoneMatch: etag,
        maxBytes: MAX_MANIFEST_BYTES,
      });
    } catch (err) {
      throw new Skip('manifest-fetch', errorText(err));
    }
    if (res.status === 'not-found') throw new Skip('no-manifest', 'the machine has no manifest yet');
    if (res.status === 'not-modified') return 'not-modified';
    this.counts.bytesDownloaded += res.body.byteLength;
    let plaintext: string;
    try {
      plaintext = open(this.ctx.keys.encKey, res.body, manifestAad(this.machineId)).toString('utf8');
    } catch (err) {
      if (err instanceof EnvelopeAuthError) throw new Skip('decrypt', 'the manifest failed authentication');
      throw err;
    }
    const parsed = parseManifest(plaintext);
    if (parsed.status === 'too-new') {
      throw new Skip('too-new', `the manifest needs reader version ${parsed.minReaderVersion}`, {
        minReaderVersion: parsed.minReaderVersion,
      });
    }
    if (parsed.status === 'invalid') throw new Skip('invalid', parsed.reason);
    if (parsed.manifest.machine.id !== this.machineId) {
      throw new Skip('invalid', 'the manifest names another machine than its prefix');
    }
    return { manifest: parsed.manifest, etag: res.etag || null, digest: sha256Hex(plaintext) };
  }

  /**
   * Apply one manifest. Returns true when a segment was missing (the caller
   * refetches the manifest); throws a {@link Skip} on any other failure.
   * Files that verified before a failure stay in place and in the state.
   */
  async #apply({ manifest, etag }: FetchedManifest, book: SyncStateBook): Promise<boolean> {
    const { known, mirrorDir } = this.ctx;
    const work: WorkItem[] = [];
    const keep = new Map<string, string>();
    let ignored = 0;
    for (const file of manifest.files) {
      if (!known.get(file.agent)?.has(file.root)) {
        ignored++;
        continue;
      }
      const key = mirrorKey(file.agent, file.root, file.relPath);
      const path = mirrorPath(this.machineDir, file);
      keep.set(key, path);
      const stored = book.state.files[key];
      const intact =
        stored !== undefined &&
        stored.agent === file.agent &&
        stored.root === file.root &&
        stored.relPath === file.relPath &&
        (await statMatches(path, stored));
      // statMatches follows a symlinked parent, so utimes only through a checked path; anything else is refetched.
      const retimable =
        intact &&
        stored.sha256 === file.sha256 &&
        (stored.sourceMtimeMs === file.mtimeMs ||
          (await resolveTarget(mirrorDir, this.machineId, file, known).then(
            (t) => t.kind === 'ready',
            () => false,
          )));
      if (intact && retimable) {
        const ids = segmentIds(file);
        if (stored.sourceMtimeMs !== file.mtimeMs) {
          const stat = await setMtime(path, file.mtimeMs);
          book.record(key, { ...stored, ...stat, sourceMtimeMs: file.mtimeMs, segments: ids });
        } else if (ids.join() !== stored.segments.join()) {
          book.record(key, { ...stored, segments: ids });
        }
        continue;
      }
      const isPrefix =
        intact &&
        stored.segments.length < file.segments.length &&
        stored.segments.every((id, i) => file.segments[i]!.id === id) &&
        file.segments.slice(0, stored.segments.length).reduce((n, s) => n + s.size, 0) === stored.size;
      work.push({ file, key, prefix: isPrefix ? stored : undefined });
    }
    this.counts.filesIgnored = ignored;

    if (work.length > 0) {
      // Each landed file takes its fetched bytes; up to FILE_CONCURRENCY files sit in staging at once,
      // each whole (a tail-append copies its recorded prefix there too).
      const toFetch = work.reduce((n, w) => n + w.file.size - (w.prefix?.size ?? 0), 0);
      const staged = work
        .map((w) => w.file.size)
        .sort((a, b) => b - a)
        .slice(0, FILE_CONCURRENCY)
        .reduce((n, size) => n + size, 0);
      const free = await this.ctx.freeBytes(this.machineDir);
      if (free - DISK_MARGIN_BYTES < toFetch + staged) {
        throw new Skip('disk-space', `needs ${toFetch + staged} bytes plus a margin; ${free} free`);
      }
    }

    await ensureMachineDir(mirrorDir, this.machineId);
    await writeMachineFile(this.machineDir, manifest.machine);
    const staging = await ensureStaging(this.machineDir);

    const deferred: Deferred[] = [];
    let failure: unknown;
    let missing = false;
    await eachLimit(work, FILE_CONCURRENCY, async (item) => {
      try {
        await this.#fetchFile(item, staging, book, deferred);
        return true;
      } catch (err) {
        if (err instanceof SegmentMissing) {
          missing = true;
          return true;
        }
        if (err instanceof PullAborted) failure = err;
        else failure ??= err;
        // A bad file says nothing of the next one; a transport or local write error would repeat for each.
        return isPerFileFailure(err);
      }
    });
    if (failure instanceof PullAborted) throw failure;
    if (missing) return true;
    if (failure !== undefined) throw failure;

    this.#checkAbort();
    this.counts.filesPruned += await pruneMirror(this.machineDir, known, keep);
    for (const d of deferred) await this.#commit(d.file, d.key, d.staged, book, undefined);
    for (const key of Object.keys(book.state.files)) {
      if (!keep.has(key)) book.forget(key);
    }
    book.commit(manifest.seq, etag);
    await book.flush();
    return false;
  }

  /** Assemble one file in staging (whole, or the recorded prefix plus its new segments), then commit it. */
  async #fetchFile(item: WorkItem, staging: string, book: SyncStateBook, deferred: Deferred[]): Promise<void> {
    const { file, prefix } = item;
    let staged = await StagedFile.create(staging);
    try {
      let from = 0;
      if (prefix) {
        const copied = await staged
          .copyFrom(mirrorPath(this.machineDir, file), prefix.size)
          .then(() => staged.digestSoFar() === prefix.sha256)
          .catch(() => false);
        if (copied) {
          from = prefix.segments.length;
        } else {
          await staged.discard();
          staged = await StagedFile.create(staging);
        }
      }
      for (let index = from; index < file.segments.length; index++) {
        const seg = file.segments[index]!;
        this.#checkAbort();
        let res;
        try {
          res = await this.ctx.client.getObject(segmentKey(this.machineId, seg.id), {
            maxBytes: MAX_SEALED_SEGMENT_BYTES,
          });
        } catch (err) {
          throw new Skip('segment-fetch', errorText(err));
        }
        if (res.status === 'not-found') throw new SegmentMissing();
        if (res.status !== 'ok') throw new Skip('segment-fetch', `a segment GET answered ${res.status}`);
        this.counts.bytesDownloaded += res.body.byteLength;
        let plain: Buffer;
        try {
          plain = open(this.ctx.keys.encKey, res.body, segmentAad(this.machineId, seg.id, index));
        } catch (err) {
          if (err instanceof EnvelopeAuthError) throw new Skip('decrypt', 'a segment failed authentication');
          throw err;
        }
        if (plain.byteLength !== seg.size || sha256Hex(plain) !== seg.sha256) {
          throw new Skip('hash-mismatch', 'a segment does not match its sha256');
        }
        await staged.write(plain);
      }
      await staged.finish(file);
    } catch (err) {
      await staged.discard();
      throw err;
    }
    await this.#commit(file, item.key, staged.path, book, deferred);
  }

  /**
   * Rename a verified file into place and record it. A type change (a file
   * or dir in the way) is deferred until after the prune; without `deferred`
   * (that later attempt) it is a write failure.
   */
  async #commit(
    file: ManifestFile,
    key: string,
    staged: string,
    book: SyncStateBook,
    deferred: Deferred[] | undefined,
  ): Promise<void> {
    const target = await resolveTarget(this.ctx.mirrorDir, this.machineId, file, this.ctx.known);
    if (target.kind === 'ignored') return;
    if (target.kind === 'blocked') {
      if (!deferred) throw new Skip('write', 'a path is still in the way after the prune');
      deferred.push({ file, key, staged });
      return;
    }
    this.#checkAbort();
    const stat = await commitStaged(this.ctx.mirrorDir, staged, target.path);
    book.record(key, {
      agent: file.agent,
      root: file.root,
      relPath: file.relPath,
      sha256: file.sha256,
      sourceMtimeMs: file.mtimeMs,
      segments: segmentIds(file),
      ...stat,
    });
    this.counts.filesWritten++;
  }
}
