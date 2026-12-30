import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'claudescope-sync-status-'));
process.env.CLAUDESCOPE_HOME = home;

const { LEGACY_STATUS_PATH, readStatus, statusPath, storageFacts, toSyncError, writeStatus } = await import('../src/sync/status.js');
const { ClockSkewError, S3Error } = await import('../src/sync/s3.js');
const {
  ClonedStateDirError,
  ManifestMissingError,
  ManifestTooLargeError,
  ManifestUnreadableError,
  PreviousSharedFileError,
} = await import('../src/sync/upload.js');
const { STATE_FILE_NAME, mirrorKey } = await import('../src/sync/mirror-fs.js');

afterAll(() => rmSync(home, { recursive: true, force: true }));

const NOW = new Date('2026-12-05T10:00:00.000Z');
const ENDPOINT = 'https://acct-secret.r2.example';
const KEY_ID = 'AKIDPLANTED';
const sha = (c: string) => c.repeat(64);
const segId = (c: string) => c.repeat(32);

describe('toSyncError', () => {
  it('maps each typed push error and S3 errors to their codes', () => {
    const cases: [unknown, string][] = [
      [new ClonedStateDirError(), 'cloned-state-dir'],
      [new ManifestMissingError(), 'manifest-missing'],
      [new ManifestUnreadableError('auth'), 'manifest-unreadable'],
      [new ManifestTooLargeError(5_000_000), 'manifest-too-large'],
      [new PreviousSharedFileError('a/b.md', 'GET failed'), 'previous-shared-file'],
      [new ClockSkewError(403), 'clock-skew'],
      [new S3Error(0, 'NetworkError', 'S3 GET x failed: fetch failed'), 'network'],
      [new S3Error(403, 'AccessDenied', 'denied'), 's3'],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network'],
      [new DOMException('The operation timed out', 'TimeoutError'), 'network'],
      [new Error('boom'), 'unknown'],
      ...[
        'DEPTH_ZERO_SELF_SIGNED_CERT',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'CERT_HAS_EXPIRED',
        'ERR_TLS_CERT_ALTNAME_INVALID',
      ].map((tls): [unknown, string] => [
        new S3Error(0, 'NetworkError', 'S3 GET x failed: fetch failed', {
          cause: Object.assign(new TypeError('fetch failed'), { cause: { code: tls } }),
        }),
        'certificate',
      ]),
    ];
    for (const [err, code] of cases) expect(toSyncError(err, NOW).code, String(err)).toBe(code);

    expect(toSyncError(new S3Error(403, 'AccessDenied', 'denied'), NOW)).toMatchObject({
      s3Code: 'AccessDenied',
      httpStatus: 403,
      at: NOW.toISOString(),
    });
  });

  it('never copies an error text carrying the endpoint or key id', () => {
    const planted = `S3 GET ${ENDPOINT}/bucket failed for Credential=${KEY_ID}/20261205/auto/s3`;
    const errors: unknown[] = [
      new S3Error(403, 'SignatureDoesNotMatch', planted),
      new S3Error(0, 'NetworkError', planted, { cause: new TypeError(planted) }),
      new S3Error(400, `${ENDPOINT}/${KEY_ID}`, planted),
      new ManifestUnreadableError('invalid'),
      Object.assign(new Error(planted), { cause: new Error(planted) }),
      planted,
    ];
    for (const err of errors) {
      const json = JSON.stringify(toSyncError(err, NOW));
      expect(json).not.toContain('acct-secret');
      expect(json).not.toContain(KEY_ID);
    }
  });

  it('omits an S3 code that is not a plain identifier', () => {
    const mapped = toSyncError(new S3Error(400, 'Bad Code<script>', 'x'), NOW);
    expect(mapped.code).toBe('s3');
    expect(mapped).not.toHaveProperty('s3Code');
  });
});

describe('status file', () => {
  const EMPTY = { bucketBytes: 0, uploaded: [], leaving: [], moved: [] };
  const HASH = 'a'.repeat(32);
  const lastPush = {
    at: NOW.toISOString(),
    outcome: 'pushed' as const,
    filesUploaded: 2,
    segmentsUploaded: 3,
    bytesUploaded: 4096,
    skippedFiles: 1,
  };

  it('round-trips for the same target and never writes running', () => {
    const status = {
      lastPush,
      bucketBytes: 123,
      uploaded: ['/p', '/gone'],
      leaving: [{ cwd: '/p', filesLeft: 2, sharedFiles: 1 }],
      moved: [
        { cwd: '/q', at: NOW.toISOString(), unknownFiles: 0 },
        { cwd: '/r', unknownFiles: 3 },
      ],
    };
    writeStatus(HASH, { ...status, running: { push: true, pull: true } } as never);
    expect(readStatus(HASH)).toEqual(status);
    const onDisk = readFileSync(statusPath(HASH), 'utf8');
    expect(onDisk).not.toContain('running');
    if (process.platform !== 'win32') expect(statSync(statusPath(HASH)).mode & 0o777).toBe(0o600);
  });

  it('reads a torn, other-target, or other-schema file as empty', () => {
    writeStatus(HASH, { ...EMPTY, lastPush, bucketBytes: 123 });
    expect(readStatus('b'.repeat(32))).toEqual(EMPTY);

    const doc = JSON.parse(readFileSync(statusPath(HASH), 'utf8'));
    writeFileSync(statusPath(HASH), JSON.stringify({ ...doc, schema: 2 }));
    expect(readStatus(HASH)).toEqual(EMPTY);

    writeFileSync(statusPath(HASH), JSON.stringify(doc).slice(0, 40));
    expect(readStatus(HASH)).toEqual(EMPTY);
  });

  it('drops malformed entries one by one and keeps the rest', () => {
    writeStatus(HASH, { ...EMPTY, lastPush, bucketBytes: 123 });
    const doc = JSON.parse(readFileSync(statusPath(HASH), 'utf8'));
    writeFileSync(
      statusPath(HASH),
      JSON.stringify({
        ...doc,
        bucketBytes: -1,
        lastPull: { at: 'never' },
        lastPushError: { code: 'made-up', at: NOW.toISOString() },
        uploaded: ['/p', 3, null],
        leaving: [null, { cwd: '/p', filesLeft: '2', sharedFiles: 0 }, { cwd: '/q', filesLeft: 1, sharedFiles: 0 }],
        moved: 'all',
      }),
    );
    expect(readStatus(HASH)).toEqual({
      ...EMPTY,
      lastPush,
      uploaded: ['/p'],
      leaving: [{ cwd: '/q', filesLeft: 1, sharedFiles: 0 }],
    });
  });

  it('reads the status of a version with one storage for its own target only, until there is a new one', () => {
    const old = 'c'.repeat(32);
    writeFileSync(LEGACY_STATUS_PATH, JSON.stringify({ schema: 1, targetHash: old, lastPush, bucketBytes: 77 }));
    expect(readStatus(old)).toEqual({ ...EMPTY, lastPush, bucketBytes: 77 });
    expect(readStatus('d'.repeat(32))).toEqual(EMPTY);

    writeStatus(old, { ...EMPTY, bucketBytes: 78 });
    expect(readStatus(old)).toEqual({ ...EMPTY, bucketBytes: 78 });
  });
});

describe('storageFacts', () => {
  function mirrorFile(relPath: string, size: number, c: string) {
    return [
      mirrorKey('claude', 'projects', relPath),
      {
        agent: 'claude',
        root: 'projects',
        relPath,
        sha256: sha(c),
        sourceMtimeMs: 1,
        segments: [segId(c)],
        size,
        mtimeMs: 1,
      },
    ] as const;
  }

  function writeMirrorState(mirrorDir: string, id: string, files: ReturnType<typeof mirrorFile>[]) {
    const dir = join(mirrorDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, STATE_FILE_NAME),
      JSON.stringify({ schema: 1, fingerprint: 'other-reader', seq: 3, etag: '"e"', files: Object.fromEntries(files) }),
    );
  }

  it('sums the push manifest and the mirrors of the given machines only', async () => {
    const dir = mkdtempSync(join(home, 'bucket-'));
    const pushStatePath = join(dir, 'push.json');
    const manifest = {
      formatVersion: 1,
      minReaderVersion: 1,
      seq: 1,
      writtenAt: NOW.toISOString(),
      machine: { id: randomUUID(), name: 'laptop', installNonce: 'nonce', home: '/home/me' },
      projects: [{ cwd: '/home/me/p' }],
      files: [
        {
          agent: 'claude',
          root: 'projects',
          relPath: 'p/a.jsonl',
          size: 300,
          mtimeMs: 1,
          sha256: sha('1'),
          segments: [
            { id: segId('1'), size: 100, sha256: sha('2') },
            { id: segId('2'), size: 200, sha256: sha('3') },
          ],
        },
        {
          agent: 'claude',
          root: 'projects',
          relPath: 'p/b.jsonl',
          size: 50,
          mtimeMs: 1,
          sha256: sha('4'),
          segments: [{ id: segId('3'), size: 50, sha256: sha('5') }],
        },
      ],
    };
    writeFileSync(pushStatePath, JSON.stringify({ manifest, gc: {}, sharedCache: {} }));

    const mirrorDir = join(dir, 'mirror');
    const [m1, m2, m3] = [randomUUID(), randomUUID(), randomUUID()];
    writeMirrorState(mirrorDir, m1, [mirrorFile('p/x.jsonl', 1000, 'a'), mirrorFile('p/y.jsonl', 24, 'b')]);
    writeMirrorState(mirrorDir, m2, [mirrorFile('q/z.jsonl', 7, 'c')]);
    writeMirrorState(mirrorDir, m3, [mirrorFile('r/w.jsonl', 100_000, 'd')]);

    expect((await storageFacts({ pushStatePath, mirrorDir, pulledMachineIds: [m1, m2] })).bucketBytes).toBe(350 + 1024 + 7);
    expect((await storageFacts({ pushStatePath: join(dir, 'none.json'), mirrorDir, pulledMachineIds: [] })).bucketBytes).toBe(0);
  });
});
