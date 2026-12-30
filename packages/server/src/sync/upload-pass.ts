import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import type { SyncLeavingProject } from '@claudescope/shared';
import { localMachine } from '../machine.js';
import { ENVELOPE_OVERHEAD, open, seal, type SyncKeys } from './envelope.js';
import {
  MAX_MANIFEST_BYTES,
  manifestAad,
  manifestKey,
  manifestVersions,
  newSegmentId,
  parseManifest,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
} from './format.js';
import type { S3Client } from './s3.js';
import { retireSegments } from './upload-plan.js';
import { saveUploadState, type UploadState } from './upload-state.js';

export interface PushOptions {
  client: S3Client;
  keys: SyncKeys;
  target: { endpoint: string; bucket: string };
  projects: readonly string[];
  compress: boolean;
  /** Storages that still hold projects which now upload here. */
  receive?: readonly MoveSource[];
  /**
   * The projects that upload to another storage now, each with the manifest read from there last. Nothing
   * that the manifest lacks is deleted here. Called right before the deletion is decided.
   */
  release?: () => ReleasedProjects;
  now?: () => number;
  signal?: AbortSignal;
  maxManifestBytes?: number;
}

export type ReleasedProjects = ReadonlyMap<string, ReleasedProject>;

interface ReleasedProject {
  storage: string;
  /** The storage took a push. It has no manifest when there was nothing to upload. */
  reached: boolean;
  manifest?: Manifest;
}

export interface MoveSource {
  client: S3Client;
  keys: SyncKeys;
  statePath: string;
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
  leaving: SyncLeavingProject[];
  /** Why the sessions that only another storage holds were not copied from there. */
  sourceError?: unknown;
  skipped: SkippedFile[];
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

const SEGMENT_ID_ATTEMPTS = 5;
const SEGMENT_PUT_ATTEMPTS = 2;
const SEGMENT_PUT_TIMEOUT_MS = 5 * 60 * 1000;

export const manifestSegmentIds = (m: Manifest | undefined): string[] =>
  m?.files.flatMap((f) => f.segments.map((s) => s.id)) ?? [];

export class StateStore {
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

export interface Pass {
  opts: PushOptions;
  machineId: string;
  now: number;
  store: StateStore;
  result: PushResult;
  /** Delete unreferenced segments now, without the time that readers of the old manifest usually get. */
  expedite?: boolean;
}

export function nextManifest(
  pass: Pass,
  prev: Manifest | undefined,
  files: ManifestFile[],
  projects: Manifest['projects'],
): Manifest {
  const { id, name, installNonce } = localMachine();
  return {
    ...manifestVersions(files),
    seq: Math.max(prev?.seq ?? 0, pass.store.state.seqFloor ?? 0) + 1,
    writtenAt: new Date(pass.now).toISOString(),
    machine: { id, name, installNonce, home: homedir() },
    projects,
    files,
  };
}

export const manifestLimit = (opts: PushOptions): number =>
  Math.min(opts.maxManifestBytes ?? MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES);

export const describeParse = (r: ReturnType<typeof parseManifest>): string => (r.status === 'invalid' ? r.reason : r.status);

/** Refuses a manifest that a reader would not accept, before anything is uploaded for it. */
export function assertCommittable(next: Manifest, opts: PushOptions): void {
  const json = JSON.stringify(next);
  const estimate = Buffer.byteLength(json, 'utf8') + ENVELOPE_OVERHEAD;
  if (estimate > manifestLimit(opts)) throw new ManifestTooLargeError(estimate, manifestLimit(opts));
  const planned = parseManifest(json);
  if (planned.status !== 'ok') {
    throw new Error(`Refusing to upload: the next manifest would not read back (${describeParse(planned)})`);
  }
}

export function differs(next: Manifest, prev: Manifest | undefined): boolean {
  if (!prev) return next.files.length > 0 || next.projects.length > 0;
  return (
    !isDeepStrictEqual(next.files, prev.files) ||
    !isDeepStrictEqual(next.projects, prev.projects) ||
    !isDeepStrictEqual(next.machine, prev.machine)
  );
}

/** Replaces the manifest in the bucket. Segments that only the old one names, and orphans, wait for deletion. */
export async function commitManifest(
  pass: Pass,
  prev: Manifest | undefined,
  next: Manifest,
  orphans: readonly string[],
  failed = false,
): Promise<void> {
  const { store, now } = pass;
  const { state } = store;
  pass.opts.signal?.throwIfAborted();
  Object.assign(next, manifestVersions(next.files));
  const sealed = seal(pass.opts.keys.encKey, Buffer.from(JSON.stringify(next), 'utf8'), manifestAad(pass.machineId));
  if (sealed.length > manifestLimit(pass.opts)) throw new ManifestTooLargeError(sealed.length, manifestLimit(pass.opts));
  const check = parseManifest(open(pass.opts.keys.encKey, sealed, manifestAad(pass.machineId)).toString('utf8'));
  if (check.status !== 'ok' || !isDeepStrictEqual(check.manifest, next)) {
    throw new Error(`Refusing to commit a manifest that does not read back: ${describeParse(check)}`);
  }
  state.pendingSeq = next.seq;
  store.save();
  const put = await pass.opts.client.putObject(manifestKey(pass.machineId), sealed);
  pass.result.bytesUploaded += sealed.length;

  const nextIds = new Set(manifestSegmentIds(next));
  state.gc = retireSegments(state.gc, [...manifestSegmentIds(prev), ...orphans], nextIds, now);
  state.manifest = next;
  if (put.status === 'ok' && put.etag) state.etag = put.etag;
  else delete state.etag;
  state.interrupted = failed;
  delete state.pendingSeq;
  store.save();
  pass.result.status = 'pushed';
  pass.result.seq = next.seq;
}

export async function putSegment(pass: Pass, body: Buffer, firstId: string, index: number): Promise<string> {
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
