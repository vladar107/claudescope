import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { open, type SyncKeys } from '../src/sync/envelope.js';
import {
  BUCKET_JSON_KEY,
  MACHINES_PREFIX,
  manifestAad,
  manifestKey,
  parseManifest,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
} from '../src/sync/format.js';
import type { FakeObject, FakeS3 } from './fake-s3.js';

type Objects = Map<string, FakeObject>;

const objectsOf = (bucket: FakeS3 | Objects): Objects => (bucket instanceof Map ? bucket : bucket.objects);
const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

function readManifest(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string): Manifest | undefined {
  const obj = objectsOf(bucket).get(manifestKey(machineId));
  if (!obj) return undefined;
  const parsed = parseManifest(open(keys.encKey, obj.body, manifestAad(machineId)).toString('utf8'));
  if (parsed.status !== 'ok') throw new Error(`manifest of ${machineId} does not parse: ${JSON.stringify(parsed)}`);
  return parsed.manifest;
}

export function requireManifest(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string): Manifest {
  const m = readManifest(bucket, keys, machineId);
  if (!m) throw new Error(`no manifest for ${machineId}`);
  return m;
}

export function fileEntry(manifest: Manifest, relPath: string, agent?: string): ManifestFile {
  const f = manifest.files.find((x) => x.relPath === relPath && (agent === undefined || x.agent === agent));
  if (!f) throw new Error(`no manifest entry ${agent ?? '*'}:${relPath}`);
  return f;
}

export function segmentBytes(
  bucket: FakeS3 | Objects,
  keys: SyncKeys,
  machineId: string,
  file: ManifestFile,
  index: number,
): Buffer {
  const seg = file.segments[index]!;
  const obj = objectsOf(bucket).get(segmentKey(machineId, seg.id));
  if (!obj) throw new Error(`segment ${index} of ${file.relPath} is missing`);
  const body = open(keys.encKey, obj.body, segmentAad(machineId, seg.id, index));
  const bytes = seg.compression === 'gzip' ? gunzipSync(body) : body;
  if (bytes.length !== seg.size || sha256(bytes) !== seg.sha256) {
    throw new Error(`segment ${index} of ${file.relPath} does not match its manifest entry`);
  }
  return bytes;
}

export function reassemble(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string, file: ManifestFile): Buffer {
  const whole = Buffer.concat(file.segments.map((_, index) => segmentBytes(bucket, keys, machineId, file, index)));
  if (whole.length !== file.size || sha256(whole) !== file.sha256) {
    throw new Error(`${file.relPath} does not match its manifest size/sha256`);
  }
  return whole;
}

interface DecryptedObject {
  key: string;
  plaintext: Buffer | null;
  raw: Buffer;
}

const MAX_ORPHAN_INDEX = 1024;
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

// An orphan has no manifest entry that says whether it is compressed.
const inflated = (body: Buffer | null): Buffer | null =>
  body?.subarray(0, 2).equals(GZIP_MAGIC) ? gunzipSync(body) : body;

function decryptAll(bucket: FakeS3 | Objects, keys: SyncKeys): DecryptedObject[] {
  const objects = objectsOf(bucket);
  const indexOf = new Map<string, number>();
  for (const key of objects.keys()) {
    const m = /^v1\/machines\/([^/]+)\/manifest$/.exec(key);
    if (!m) continue;
    try {
      for (const f of readManifest(objects, keys, m[1]!)?.files ?? []) {
        f.segments.forEach((s, i) => indexOf.set(segmentKey(m[1]!, s.id), i));
      }
    } catch {}
  }
  const out: DecryptedObject[] = [];
  for (const [key, { body }] of objects) {
    out.push({ key, raw: body, plaintext: inflated(decryptOne(key, body, keys, indexOf)) });
  }
  return out;
}

function decryptOne(key: string, body: Buffer, keys: SyncKeys, indexOf: Map<string, number>): Buffer | null {
  if (key === BUCKET_JSON_KEY) return body;
  const tryOpen = (aad: Parameters<typeof open>[2]): Buffer | null => {
    try {
      return open(keys.encKey, body, aad);
    } catch {
      return null;
    }
  };
  if (!key.startsWith(MACHINES_PREFIX)) return null;
  const [machineId, kind, segId] = key.slice(MACHINES_PREFIX.length).split('/');
  if (!machineId) return null;
  try {
    if (kind === 'manifest' && segId === undefined) return tryOpen(manifestAad(machineId));
    if (kind === 'seg' && segId) {
      const known = indexOf.get(key);
      if (known !== undefined) return tryOpen(segmentAad(machineId, segId, known));
      for (let i = 0; i <= MAX_ORPHAN_INDEX; i++) {
        const p = tryOpen(segmentAad(machineId, segId, i));
        if (p) return p;
      }
    }
  } catch {}
  return null;
}

export function bucketText(bucket: FakeS3 | Objects, keys: SyncKeys): string {
  return decryptAll(bucket, keys)
    .map((o) => (o.plaintext ?? o.raw).toString('utf8'))
    .join('\n');
}
