import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EnvelopeAuthError,
  WeakKdfParamsError,
  deriveKeys,
  open,
  seal,
  type KdfParams,
} from '../src/sync/envelope.js';
import {
  BUCKET_JSON_KEY,
  BucketFormatError,
  COMPRESSED_READER_VERSION,
  FORMAT_VERSION,
  KdfDowngradeError,
  MAX_SEGMENT_BYTES,
  WrongPassphraseError,
  initBucket,
  isSafeRelPath,
  manifestAad,
  openBucket,
  parseManifest,
  segmentAad,
  type Manifest,
} from '../src/sync/format.js';
import { S3Client } from '../src/sync/s3.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

const kdf = (N = 2 ** 15): KdfParams => ({ kdf: 'scrypt', N, r: 8, p: 1, salt: randomBytes(16).toString('base64') });
const PASS = 'correct horse battery staple';

describe('bucket init and open', () => {
  let s3: FakeS3;
  let client: S3Client;

  beforeEach(async () => {
    s3 = await startFakeS3();
    client = new S3Client({
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    });
  });
  afterEach(() => s3.close());

  function editBucketJson(edit: (json: { formatVersion: number; kdf: KdfParams; keycheck?: string }) => void): void {
    const obj = s3.objects.get(BUCKET_JSON_KEY)!;
    const json = JSON.parse(obj.body.toString('utf8'));
    edit(json);
    s3.objects.set(BUCKET_JSON_KEY, { ...obj, body: Buffer.from(JSON.stringify(json)) });
  }

  it('init is one object; a second init writes nothing and leaves bucket.json untouched', async () => {
    const first = await initBucket(client, PASS, { kdf: kdf() });
    expect(first.status).toBe('created');
    expect([...s3.objects.keys()]).toEqual([BUCKET_JSON_KEY]);
    const bucketJson = s3.objects.get(BUCKET_JSON_KEY)!.body;
    const puts = s3.requests.filter((r) => r.method === 'PUT').length;

    expect(await initBucket(client, 'another passphrase', { kdf: kdf() })).toEqual({ status: 'exists' });
    expect(s3.objects.get(BUCKET_JSON_KEY)!.body.equals(bucketJson)).toBe(true);
    expect(s3.requests.filter((r) => r.method === 'PUT').length).toBe(puts);
    expect(JSON.parse(bucketJson.toString('utf8')).formatVersion).toBe(1);
  });

  it('init racing another machine (bucket.json appears after the HEAD) reports exists', async () => {
    await initBucket(client, PASS, { kdf: kdf() });
    const bucketJson = s3.objects.get(BUCKET_JSON_KEY)!.body;
    s3.failNext({ status: 404, code: 'NoSuchKey' }, (r) => r.method === 'HEAD');
    expect(await initBucket(client, 'another passphrase', { kdf: kdf() })).toEqual({ status: 'exists' });
    expect(s3.objects.get(BUCKET_JSON_KEY)!.body.equals(bucketJson)).toBe(true);
  });

  it('a provider that ignores If-None-Match still cannot have bucket.json overwritten by init', async () => {
    s3.ignoreIfNoneMatch = true;
    await initBucket(client, PASS, { kdf: kdf() });
    const bucketJson = s3.objects.get(BUCKET_JSON_KEY)!.body;
    expect(await initBucket(client, 'another passphrase', { kdf: kdf() })).toEqual({ status: 'exists' });
    expect(s3.objects.get(BUCKET_JSON_KEY)!.body.equals(bucketJson)).toBe(true);
  });

  it('a bucket.json without a usable keycheck is invalid, not a wrong passphrase', async () => {
    await initBucket(client, PASS, { kdf: kdf() });
    for (const keycheck of [undefined, '', 'not base64!', 'AAAA']) {
      editBucketJson((j) => {
        if (keycheck === undefined) delete j.keycheck;
        else j.keycheck = keycheck;
      });
      await expect(openBucket(client, PASS), String(keycheck)).rejects.toMatchObject({
        name: 'BucketFormatError',
        reason: 'invalid',
      });
    }
  });

  it('an empty bucket is not-initialized; a bucket from a newer format is too-new', async () => {
    await expect(openBucket(client, PASS)).rejects.toMatchObject({ reason: 'not-initialized' });
    await initBucket(client, PASS, { kdf: kdf() });
    editBucketJson((j) => {
      j.formatVersion = FORMAT_VERSION + 1;
    });
    const err = await openBucket(client, PASS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BucketFormatError);
    expect(err).toMatchObject({ reason: 'too-new' });
  });

  it('a racing write that lands over ours on a provider ignoring If-None-Match is detected by the read-back', async () => {
    s3.ignoreIfNoneMatch = true;
    const theirs = Buffer.from('{"formatVersion":1,"from":"the other machine"}');
    s3.onRequest = (req) => {
      if (req.method === 'GET' && req.key === BUCKET_JSON_KEY) {
        s3.objects.set(BUCKET_JSON_KEY, { body: theirs, etag: '"theirs"' });
      }
    };
    expect(await initBucket(client, PASS, { kdf: kdf() })).toEqual({ status: 'exists' });
    expect(s3.objects.get(BUCKET_JSON_KEY)!.body.equals(theirs)).toBe(true);
  });

  it('opens with the right passphrase, returning the same keys and params to pin', async () => {
    const params = kdf();
    const created = await initBucket(client, PASS, { kdf: params });
    const opened = await openBucket(client, PASS, params);
    expect(opened.params).toEqual(params);
    expect(created.status === 'created' && opened.keys.encKey.equals(created.keys.encKey)).toBe(true);
  });

  it('a wrong passphrase throws WrongPassphraseError', async () => {
    await initBucket(client, PASS, { kdf: kdf() });
    await expect(openBucket(client, 'Correct horse battery staple')).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it('a bucket.json lowered below the floor is refused, even with no pin', async () => {
    await initBucket(client, PASS, { kdf: kdf() });
    editBucketJson((j) => {
      j.kdf.N = 2 ** 14;
    });
    await expect(openBucket(client, PASS)).rejects.toBeInstanceOf(WeakKdfParamsError);
  });

  it('any change from the pinned params is refused: lower N, higher N, or another salt', async () => {
    const pinned = kdf(2 ** 16);
    await initBucket(client, PASS, { kdf: pinned });
    const edits: ((k: KdfParams) => void)[] = [
      (k) => (k.N = 2 ** 15),
      (k) => (k.N = 2 ** 17),
      (k) => (k.salt = randomBytes(16).toString('base64')),
    ];
    for (const edit of edits) {
      editBucketJson((j) => {
        j.kdf = { ...pinned };
        edit(j.kdf);
      });
      await expect(openBucket(client, PASS, pinned)).rejects.toBeInstanceOf(KdfDowngradeError);
    }
    editBucketJson((j) => {
      j.kdf = { ...pinned };
    });
    expect((await openBucket(client, PASS, pinned)).params).toEqual(pinned);
  });
});

describe('manifest', () => {
  const valid = (): Manifest => ({
    formatVersion: 1,
    minReaderVersion: 1,
    seq: 3,
    writtenAt: '2026-12-05T10:00:00.000Z',
    machine: { id: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'laptop', installNonce: 'n1', home: '/Users/me' },
    projects: [{ cwd: '/Users/me/src/app' }],
    files: [
      {
        agent: 'claude-code',
        root: 'projects',
        relPath: '-Users-me-src-app/5b1e.jsonl',
        size: 30,
        mtimeMs: 1_765_000_000_000,
        sha256: 'a'.repeat(64),
        segments: [
          { id: 'b'.repeat(32), size: 20, sha256: 'c'.repeat(64) },
          { id: 'd'.repeat(32), size: 10, sha256: 'e'.repeat(64) },
        ],
      },
    ],
  });
  const withFile = (patch: Partial<Manifest['files'][number]>) => {
    const m = valid();
    m.files[0] = { ...m.files[0]!, ...patch };
    return JSON.stringify(m);
  };

  it('accepts a valid manifest and drops unknown fields', () => {
    const res = parseManifest(JSON.stringify({ ...valid(), futureOptional: true }));
    expect(res).toEqual({ status: 'ok', manifest: valid() });
  });

  it('drops a git remote an older writer put on a project', () => {
    const m = { ...valid(), projects: [{ cwd: '/Users/me/src/app', gitRemote: 'https://github.com/me/app.git' }] };
    expect(parseManifest(JSON.stringify(m))).toEqual({ status: 'ok', manifest: valid() });
  });

  it('rejects unsafe relPaths', () => {
    for (const relPath of ['../x', 'a/../../x', '/abs', 'a//b', 'a\\b', './a', 'a/', '', 'a\0b']) {
      expect(isSafeRelPath(relPath), relPath).toBe(false);
      expect(parseManifest(withFile({ relPath })).status, relPath).toBe('invalid');
    }
    expect(isSafeRelPath('a/b..c/.d')).toBe(true);
  });

  it('rejects a file path repeated under the same agent and root, including case and Unicode-form variants', () => {
    const twice = (relPath: string, root = 'projects') => {
      const m = valid();
      m.files.push({ ...m.files[0]!, root, relPath, segments: [{ id: 'f'.repeat(32), size: 30, sha256: 'c'.repeat(64) }] });
      return parseManifest(JSON.stringify(m)).status;
    };
    expect(twice('-Users-me-src-app/5b1e.jsonl')).toBe('invalid');
    expect(twice('-Users-me-src-app/5B1E.jsonl')).toBe('invalid');
    expect(twice('-Users-me-src-app/5b1e.jsonl', 'app')).toBe('ok');
    const nfc = valid();
    nfc.files[0]!.relPath = 'caf\u00e9.jsonl';
    nfc.files.push({
      ...nfc.files[0]!,
      relPath: 'cafe\u0301.jsonl',
      segments: [{ id: 'f'.repeat(32), size: 30, sha256: 'c'.repeat(64) }],
    });
    expect(parseManifest(JSON.stringify(nfc)).status).toBe('invalid');
  });

  it('rejects a file whose path is a directory of another file under the same agent and root', () => {
    const pair = (first: string, second: string, root = 'projects') => {
      const m = valid();
      m.files[0]!.relPath = first;
      m.files.push({ ...m.files[0]!, root, relPath: second, segments: [{ id: 'f'.repeat(32), size: 30, sha256: 'c'.repeat(64) }] });
      return parseManifest(JSON.stringify(m)).status;
    };
    expect(pair('a', 'a/b')).toBe('invalid');
    expect(pair('a/b/c', 'a/b')).toBe('invalid');
    expect(pair('A', 'a/b')).toBe('invalid');
    expect(pair('a', 'a/b', 'app')).toBe('ok');
    expect(pair('a/b', 'a/c')).toBe('ok');
    expect(pair('ab', 'a/b')).toBe('ok');
  });

  it('rejects a segment id referenced twice, within a file or across files', () => {
    const seg = { id: 'b'.repeat(32), size: 15, sha256: 'c'.repeat(64) };
    expect(parseManifest(withFile({ segments: [seg, seg] })).status).toBe('invalid');
    const m = valid();
    m.files.push({ ...m.files[0]!, relPath: 'other.jsonl', size: 20, segments: [m.files[0]!.segments[0]!] });
    expect(parseManifest(JSON.stringify(m)).status).toBe('invalid');
  });

  describe('segment compression', () => {
    const withCompression = (compression: unknown, versions: Partial<Manifest>): string => {
      const m = { ...valid(), ...versions };
      Object.assign(m.files[0]!.segments[1]!, { compression });
      return JSON.stringify(m);
    };
    const V2 = { formatVersion: 2, minReaderVersion: 2 };

    it('reads a version 2 manifest whose file holds a plain and a gzip segment', () => {
      const json = withCompression('gzip', V2);
      expect(parseManifest(json)).toEqual({ status: 'ok', manifest: JSON.parse(json) });
    });

    it('reads a version 2 manifest without a compressed segment', () => {
      expect(parseManifest(JSON.stringify({ ...valid(), ...V2 }))).toEqual({
        status: 'ok',
        manifest: { ...valid(), ...V2 },
      });
    });

    it.each(['zstd', 'GZIP', '', null, true])('rejects the unknown compression %j', (compression) => {
      expect(parseManifest(withCompression(compression, V2)).status).toBe('invalid');
    });

    it.each([1, 2])('rejects a gzip segment that a version 1 reader is let in to (formatVersion %i)', (formatVersion) => {
      expect(parseManifest(withCompression('gzip', { formatVersion, minReaderVersion: 1 })).status).toBe('invalid');
    });
  });

  it('rejects a missing or unsafe root, and a segment over the size cap', () => {
    expect(parseManifest(withFile({ root: undefined as unknown as string })).status).toBe('invalid');
    expect(parseManifest(withFile({ root: '../x' })).status).toBe('invalid');
    const big = MAX_SEGMENT_BYTES + 1;
    expect(
      parseManifest(withFile({ size: big, segments: [{ id: 'b'.repeat(32), size: big, sha256: 'c'.repeat(64) }] }))
        .status,
    ).toBe('invalid');
  });

  it('rejects segment ids that could address another object, and sizes that do not add up', () => {
    expect(parseManifest(withFile({ segments: [{ id: '../manifest', size: 30, sha256: 'c'.repeat(64) }] })).status).toBe(
      'invalid',
    );
    expect(parseManifest(withFile({ size: 31 })).status).toBe('invalid');
    expect(parseManifest(withFile({ agent: '../x' })).status).toBe('invalid');
  });

  it('a sealed manifest from a newer format still decrypts and reads as too-new', async () => {
    const keys = await deriveKeys(PASS, kdf());
    const machineId = valid().machine.id;
    const version = COMPRESSED_READER_VERSION + 1;
    const newer = { ...valid(), formatVersion: version, minReaderVersion: version };
    expect(Object.keys(manifestAad(machineId)).sort()).toEqual(['machineId', 'objectKey', 'segmentIndex']);
    const sealed = seal(keys.encKey, Buffer.from(JSON.stringify(newer)), manifestAad(machineId));
    expect(parseManifest(open(keys.encKey, sealed, manifestAad(machineId)).toString('utf8'))).toEqual({
      status: 'too-new',
      minReaderVersion: version,
    });
  });

  it('segment and manifest AADs bind position: a swapped or relocated object fails', async () => {
    const keys = await deriveKeys(PASS, kdf());
    const machineId = valid().machine.id;
    const otherMachine = '11111111-1111-4111-8111-111111111111';
    const [a, b] = ['a'.repeat(32), 'b'.repeat(32)];
    const segA = seal(keys.encKey, Buffer.from('first'), segmentAad(machineId, a, 0));
    expect(open(keys.encKey, segA, segmentAad(machineId, a, 0)).toString()).toBe('first');
    for (const aad of [
      segmentAad(machineId, b, 0),
      segmentAad(machineId, a, 1),
      segmentAad(otherMachine, a, 0),
      manifestAad(machineId),
    ]) {
      expect(() => open(keys.encKey, segA, aad)).toThrow(EnvelopeAuthError);
    }
    const manifest = seal(keys.encKey, Buffer.from('{}'), manifestAad(machineId));
    expect(() => open(keys.encKey, manifest, manifestAad(otherMachine))).toThrow(EnvelopeAuthError);
  });

  it('a manifest needing a newer reader is too-new, before its shape is judged', () => {
    expect(parseManifest(JSON.stringify({ ...valid(), minReaderVersion: 3, formatVersion: 3 }))).toEqual({
      status: 'too-new',
      minReaderVersion: 3,
    });
    expect(parseManifest(JSON.stringify({ minReaderVersion: 7, files: 'reshaped' }))).toEqual({
      status: 'too-new',
      minReaderVersion: 7,
    });
  });
});
