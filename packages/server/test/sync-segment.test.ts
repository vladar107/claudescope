import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MAX_SEGMENT_BYTES } from '../src/sync/format.js';
import { SegmentMismatchError, packSegment, unpackSegment } from '../src/sync/segment.js';
import { sha256 } from './helpers.js';

const gzipEntry = (plain: Buffer) => ({ size: plain.length, sha256: sha256(plain), compression: 'gzip' as const });

describe('sync segments', () => {
  it('refuses a segment over the size limit even when its size and sha256 match', async () => {
    const atLimit = Buffer.alloc(MAX_SEGMENT_BYTES);
    expect((await unpackSegment(gzipSync(atLimit), gzipEntry(atLimit))).equals(atLimit)).toBe(true);

    const over = Buffer.alloc(MAX_SEGMENT_BYTES + 1);
    const outcome = await unpackSegment(gzipSync(over), gzipEntry(over)).then(
      () => 'accepted',
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(SegmentMismatchError);
  });

  it.each([
    ['random bytes', randomBytes(4096)],
    ['a few bytes', Buffer.from('{}\n')],
    ['no bytes', Buffer.alloc(0)],
  ])('stores %s plain, because gzip does not make them smaller', async (_, plain) => {
    expect(await packSegment(plain, true)).toEqual({ body: plain });
  });
});
