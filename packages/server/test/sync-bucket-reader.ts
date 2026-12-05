/**
 * Test-side reader of a sync bucket held by the fake S3 server: decrypts and
 * parses a machine's manifest, reassembles a file from its segments (checking
 * every segment's and the whole file's sha256), and decrypts every object for
 * leak scans. Independent of the upload code on purpose; only the format and
 * envelope primitives are shared.
 */

import { createHash } from 'node:crypto';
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

/** `machineId`'s manifest, decrypted and parsed; undefined when there is none. Throws when it does not read. */
export function readManifest(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string): Manifest | undefined {
  const obj = objectsOf(bucket).get(manifestKey(machineId));
  if (!obj) return undefined;
  const parsed = parseManifest(open(keys.encKey, obj.body, manifestAad(machineId)).toString('utf8'));
  if (parsed.status !== 'ok') throw new Error(`manifest of ${machineId} does not parse: ${JSON.stringify(parsed)}`);
  return parsed.manifest;
}

/** Like {@link readManifest}, but a missing manifest throws. */
export function requireManifest(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string): Manifest {
  const m = readManifest(bucket, keys, machineId);
  if (!m) throw new Error(`no manifest for ${machineId}`);
  return m;
}

/** The manifest entry at `relPath` (optionally of one agent); throws when absent. */
export function fileEntry(manifest: Manifest, relPath: string, agent?: string): ManifestFile {
  const f = manifest.files.find((x) => x.relPath === relPath && (agent === undefined || x.agent === agent));
  if (!f) throw new Error(`no manifest entry ${agent ?? '*'}:${relPath}`);
  return f;
}

/** A file's bytes, reassembled from its segments; every segment and the whole are hash-checked. */
export function reassemble(bucket: FakeS3 | Objects, keys: SyncKeys, machineId: string, file: ManifestFile): Buffer {
  const objects = objectsOf(bucket);
  const parts = file.segments.map((seg, index) => {
    const obj = objects.get(segmentKey(machineId, seg.id));
    if (!obj) throw new Error(`segment ${index} of ${file.relPath} is missing`);
    const bytes = open(keys.encKey, obj.body, segmentAad(machineId, seg.id, index));
    if (bytes.length !== seg.size || sha256(bytes) !== seg.sha256) {
      throw new Error(`segment ${index} of ${file.relPath} does not match its manifest entry`);
    }
    return bytes;
  });
  const whole = Buffer.concat(parts);
  if (whole.length !== file.size || sha256(whole) !== file.sha256) {
    throw new Error(`${file.relPath} does not match its manifest size/sha256`);
  }
  return whole;
}

export interface DecryptedObject {
  key: string;
  /** Plaintext (`bucket.json` as stored); null when the object opens with none of the AADs tried. */
  plaintext: Buffer | null;
  /** The stored bytes. */
  raw: Buffer;
}

/** How far to search for the index of a segment no manifest references. */
const MAX_ORPHAN_INDEX = 1024;

/**
 * Every object in the bucket, decrypted. A referenced segment opens with its
 * manifest index; an unreferenced one is tried against indexes up to
 * {@link MAX_ORPHAN_INDEX}. Objects that open with nothing come back with a
 * null plaintext, so a leak scan can still look at their raw bytes.
 */
export function decryptAll(bucket: FakeS3 | Objects, keys: SyncKeys): DecryptedObject[] {
  const objects = objectsOf(bucket);
  const indexOf = new Map<string, number>();
  for (const key of objects.keys()) {
    const m = /^v1\/machines\/([^/]+)\/manifest$/.exec(key);
    if (!m) continue;
    try {
      for (const f of readManifest(objects, keys, m[1]!)?.files ?? []) {
        f.segments.forEach((s, i) => indexOf.set(segmentKey(m[1]!, s.id), i));
      }
    } catch {
      /* an unreadable manifest is reported as such below */
    }
  }
  const out: DecryptedObject[] = [];
  for (const [key, { body }] of objects) {
    out.push({ key, raw: body, plaintext: decryptOne(key, body, keys, indexOf) });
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
  } catch {
    /* a key that is not a valid machine or segment key */
  }
  return null;
}

/** All decrypted plaintexts (raw bytes for objects that do not open) joined, for substring leak checks. */
export function bucketText(bucket: FakeS3 | Objects, keys: SyncKeys): string {
  return decryptAll(bucket, keys)
    .map((o) => (o.plaintext ?? o.raw).toString('utf8'))
    .join('\n');
}
