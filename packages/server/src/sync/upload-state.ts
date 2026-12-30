import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import { entryKey, isSegmentId, parseManifest, type Manifest } from './format.js';
import type { GcState } from './upload-plan.js';

export interface UploadState {
  etag?: string;
  keyId?: string;
  manifest?: Manifest;
  gc: GcState;
  lastSweepAt?: number;
  interrupted?: boolean;
  pendingSeq?: number;
  sharedCache: Record<string, { sha256: string; content: string }>;
  seqFloor?: number;
  /** The projects of each uploaded file, by entry key. Files from before this was recorded have none. */
  owners: Record<string, string[]>;
  /** Projects that left for another storage. Without `at`, some of their objects may still be there. */
  moved: Record<string, { at?: number; unknownFiles: number }>;
}

export const SYNC_STATE_DIR = join(CLAUDESCOPE_HOME, 'sync');
const TEMP_FILE_RE = /^(.+)\.(\d+)\.[0-9a-f]{8}\.tmp$/;

export function normalizeEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

export function uploadStatePath(target: { endpoint: string; bucket: string }, machineId: string): string {
  const id = createHash('sha256')
    .update(`${normalizeEndpoint(target.endpoint)}\n${target.bucket}\n${machineId}`)
    .digest('hex')
    .slice(0, 32);
  return join(SYNC_STATE_DIR, `push-${id}.json`);
}

const emptyState = (): UploadState => ({ gc: {}, sharedCache: {}, owners: {}, moved: {} });
const SHARED_KEY_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\/[^/].*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isNonNegative(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function loadUploadState(path: string): UploadState {
  sweepTempFiles(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return emptyState();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return emptyState();
  const o = raw as Record<string, unknown>;
  const state = emptyState();

  if (typeof o.manifest === 'object' && o.manifest !== null) {
    const parsed = parseManifest(JSON.stringify(o.manifest));
    if (parsed.status === 'ok') {
      state.manifest = parsed.manifest;
      if (typeof o.etag === 'string' && o.etag !== '') state.etag = o.etag;
    }
  }
  if (typeof o.keyId === 'string' && SHA256_RE.test(o.keyId)) state.keyId = o.keyId;

  if (typeof o.gc === 'object' && o.gc !== null && !Array.isArray(o.gc)) {
    for (const [id, entry] of Object.entries(o.gc as Record<string, unknown>)) {
      if (!isSegmentId(id) || typeof entry !== 'object' || entry === null) continue;
      const { firstUnreferencedAt, sightings } = entry as Record<string, unknown>;
      if (!isNonNegative(firstUnreferencedAt) || !isNonNegative(sightings) || !Number.isInteger(sightings)) continue;
      state.gc[id] = { firstUnreferencedAt, sightings };
    }
  }

  if (typeof o.sharedCache === 'object' && o.sharedCache !== null && !Array.isArray(o.sharedCache)) {
    for (const [key, entry] of Object.entries(o.sharedCache as Record<string, unknown>)) {
      if (!SHARED_KEY_RE.test(key) || typeof entry !== 'object' || entry === null) continue;
      const { sha256, content } = entry as Record<string, unknown>;
      if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256) || typeof content !== 'string') continue;
      state.sharedCache[key] = { sha256, content };
    }
  }

  if (isNonNegative(o.lastSweepAt)) state.lastSweepAt = o.lastSweepAt;
  if (isNonNegative(o.pendingSeq) && Number.isSafeInteger(o.pendingSeq)) state.pendingSeq = o.pendingSeq;
  if (isNonNegative(o.seqFloor) && Number.isSafeInteger(o.seqFloor)) state.seqFloor = o.seqFloor;
  if (o.interrupted === true) state.interrupted = true;
  if (typeof o.owners === 'object' && o.owners !== null && !Array.isArray(o.owners)) {
    for (const [key, cwds] of Object.entries(o.owners as Record<string, unknown>)) {
      if (Array.isArray(cwds) && cwds.length > 0 && cwds.every((c) => typeof c === 'string')) state.owners[key] = cwds;
    }
  }
  // A version that recorded no owners never took a project out of a manifest, so all files in one with a
  // single project belong to it. Later that does not hold: files of a project that moved away can remain.
  if (o.owners === undefined && state.manifest?.projects.length === 1) {
    const { cwd } = state.manifest.projects[0]!;
    for (const f of state.manifest.files) state.owners[entryKey(f)] = [cwd];
  }
  if (typeof o.moved === 'object' && o.moved !== null && !Array.isArray(o.moved)) {
    for (const [cwd, entry] of Object.entries(o.moved as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { at, unknownFiles } = entry as Record<string, unknown>;
      state.moved[cwd] = {
        ...(isNonNegative(at) ? { at } : {}),
        unknownFiles: isNonNegative(unknownFiles) ? unknownFiles : 0,
      };
    }
  }
  return state;
}

export function sweepTempFiles(path: string, opts: { anyPid?: boolean } = {}): void {
  const dir = dirname(path);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = TEMP_FILE_RE.exec(name);
    if (!m || m[1] !== basename(path)) continue;
    const pid = Number(m[2]);
    if (!opts.anyPid && pid !== process.pid && isAlive(pid)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {}
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function saveUploadState(path: string, state: UploadState | string): void {
  ensureStateDir();
  ensureStateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const serialized = typeof state === 'string' ? state : JSON.stringify(state);
    writeFileSync(tmp, `${serialized}\n`, { mode: STATE_FILE_MODE });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}
