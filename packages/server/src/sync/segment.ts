import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { MAX_SEGMENT_BYTES, type ManifestSegment, type SegmentCompression } from './format.js';
import { sha256Hex } from './s3.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export class SegmentMismatchError extends Error {
  constructor() {
    super('a segment does not match its sha256');
    this.name = 'SegmentMismatchError';
  }
}

export async function packSegment(
  plain: Buffer,
  compress: boolean,
): Promise<{ body: Buffer; compression?: SegmentCompression }> {
  if (!compress) return { body: plain };
  const body = await gzipAsync(plain);
  return body.length < plain.length ? { body, compression: 'gzip' } : { body: plain };
}

export async function unpackSegment(
  body: Buffer,
  segment: Pick<ManifestSegment, 'size' | 'sha256' | 'compression'>,
): Promise<Buffer> {
  let plain = body;
  if (segment.compression === 'gzip') {
    try {
      // Bucket content is untrusted: a small segment could expand without limit.
      plain = await gunzipAsync(body, { maxOutputLength: MAX_SEGMENT_BYTES });
    } catch {
      throw new SegmentMismatchError();
    }
  }
  if (plain.length !== segment.size || sha256Hex(plain) !== segment.sha256) throw new SegmentMismatchError();
  return plain;
}
