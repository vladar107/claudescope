import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sha256 } from './helpers.js';
import { fileEntry } from './sync-bucket-reader.js';
import { nextTurn, uploadHarness, writes, type Bucket, type Project } from './sync-upload-fixture.js';
import type { Manifest } from '../src/sync/format.js';
import type { S3Client } from '../src/sync/s3.js';

const reader = vi.hoisted(() => ({ format1: false }));

// The rule of Claudescope 0.35.0: refuse minReaderVersion above 1, else drop the fields it does not know.
vi.mock('../src/sync/format.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/sync/format.js')>();
  const parseAsFormat1: typeof mod.parseManifest = (json) => {
    const m = JSON.parse(json) as Manifest;
    if (m.minReaderVersion > 1) return { status: 'too-new', minReaderVersion: m.minReaderVersion };
    for (const f of m.files) for (const s of f.segments) delete s.compression;
    return mod.parseManifest(JSON.stringify(m));
  };
  return {
    ...mod,
    parseManifest: (json: string) => (reader.format1 ? parseAsFormat1(json) : mod.parseManifest(json)),
  };
});

const { box, keys, machineId, newBucket, newClaudeProject } = await uploadHarness({
  prefix: 'claudescope-sync-compression-',
  passphrase: 'compression passphrase',
});

const { reindex } = await import('../src/data/indexing/index.js');
const { ENVELOPE_OVERHEAD } = await import('../src/sync/envelope.js');
const { segmentKey } = await import('../src/sync/format.js');
const { pullAll } = await import('../src/sync/download.js');
const { S3Error } = await import('../src/sync/s3.js');

const LONG = 'the same words again '.repeat(40);
const INCOMPRESSIBLE = '{}\n';
const V1 = { formatVersion: 1, minReaderVersion: 1 };
const V2 = { formatVersion: 2, minReaderVersion: 2 };

afterEach(() => {
  reader.format1 = false;
});

function newMirror(bucket: Bucket) {
  const mirrorDir = mkdtempSync(join(box.work, 'pulled-'));
  const localMachineId = randomUUID();
  return {
    async pull() {
      const res = await pullAll({ client: bucket.client, keys, localMachineId, mirrorDir });
      if (res.status !== 'done') throw new Error(`pull failed: ${res.error}`);
      return res.machines.find((m) => m.machineId === machineId)!;
    },
    async pullAsFormat1() {
      reader.format1 = true;
      try {
        return await this.pull();
      } finally {
        reader.format1 = false;
      }
    },
    read: (p: Project) => readFileSync(join(mirrorDir, machineId, 'claude-code', 'projects', p.relPath), 'utf8'),
    snapshot: () =>
      readdirSync(mirrorDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .sort()
        .map((path) => [path, readFileSync(path, 'utf8'), statSync(path).mtimeMs]),
  };
}

const source = (p: Project): string => readFileSync(p.path, 'utf8');
const compressionsOf = (bucket: Bucket, p: Project) =>
  fileEntry(bucket.manifest(), p.relPath).segments.map((s) => s.compression);

async function indexed(...labels: string[]): Promise<Project[]> {
  const projects = labels.map((l) => newClaudeProject(l));
  for (const p of projects) appendFileSync(p.path, nextTurn(p, LONG));
  await reindex();
  return projects;
}

describe('round trip', () => {
  it.each([true, false])('a transcript pushed with compress %s arrives byte for byte', async (compress) => {
    const [p] = await indexed(`round-${compress}`);
    const bucket = await newBucket();

    await bucket.push([p!.cwd], { compress });

    const manifest = bucket.manifest();
    expect(manifest).toMatchObject(compress ? V2 : V1);
    const entry = fileEntry(manifest, p!.relPath);
    const plain = source(p!);
    const described = { size: Buffer.byteLength(plain), sha256: sha256(Buffer.from(plain)) };
    expect(entry).toMatchObject(described);
    const [seg] = entry.segments;
    expect(entry.segments).toEqual([{ id: seg!.id, ...described, ...(compress ? { compression: 'gzip' } : {}) }]);
    const stored = bucket.fake.objects.get(segmentKey(machineId, seg!.id))!.body.length;
    if (compress) expect(stored).toBeLessThan(described.size);
    else expect(stored).toBe(described.size + ENVELOPE_OVERHEAD);

    const mirror = newMirror(bucket);
    expect(await mirror.pull()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(plain);
  });

  it('one file can hold both kinds, and a segment that gzip does not shrink is stored plain', async () => {
    const [p] = await indexed('mixed');
    const bucket = await newBucket();
    await bucket.push([p!.cwd], { compress: false });
    for (const [text, compress] of [
      [nextTurn(p!, LONG), true],
      [nextTurn(p!, LONG), false],
      [INCOMPRESSIBLE, true],
    ] as const) {
      appendFileSync(p!.path, text);
      expect(await bucket.push([p!.cwd], { compress })).toMatchObject({ status: 'pushed', segmentsUploaded: 1 });
    }

    expect(compressionsOf(bucket, p!)).toEqual([undefined, 'gzip', undefined, undefined]);
    expect(fileEntry(bucket.manifest(), p!.relPath).segments.at(-1)).not.toHaveProperty('compression');
    const mirror = newMirror(bucket);
    expect(await mirror.pull()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(source(p!));
  });
});

describe('a change of the setting', () => {
  it.each([true, false])('uploads nothing again after a push with compress %s', async (compress) => {
    const [p] = await indexed(`change-${compress}`);
    const bucket = await newBucket();
    await bucket.push([p!.cwd], { compress });
    const before = bucket.manifest();
    bucket.mark();

    const res = await bucket.push([p!.cwd], { compress: !compress });

    expect(res).toMatchObject({ status: 'unchanged', seq: 1, segmentsUploaded: 0, bytesUploaded: 0 });
    expect(writes(bucket.since())).toEqual([]);
    expect(bucket.manifest()).toEqual(before);

    appendFileSync(p!.path, nextTurn(p!, LONG));
    await bucket.push([p!.cwd], { compress: !compress });
    expect(compressionsOf(bucket, p!)).toEqual(compress ? ['gzip', undefined] : [undefined, 'gzip']);
    expect(fileEntry(bucket.manifest(), p!.relPath).segments[0]).toEqual(before.files[0]!.segments[0]);
    const mirror = newMirror(bucket);
    await mirror.pull();
    expect(mirror.read(p!)).toBe(source(p!));
  });

  it('applies to a push that already waits behind a running one', async () => {
    const [a, b] = await indexed('wait-a', 'wait-b');
    const bucket = await newBucket();

    await Promise.all([
      bucket.push([a!.cwd], { compress: true }),
      bucket.push([a!.cwd, b!.cwd], { compress: true }),
      bucket.push([a!.cwd, b!.cwd], { compress: false }),
    ]);

    expect(compressionsOf(bucket, a!)).toEqual(['gzip']);
    expect(compressionsOf(bucket, b!)).toEqual([undefined]);
  });
});

describe('a reader of format 1', () => {
  it('reads plain uploads, then reports too-new and keeps its mirror once a segment is compressed', async () => {
    const [p] = await indexed('old-reader');
    const bucket = await newBucket();
    await bucket.push([p!.cwd], { compress: false });
    const mirror = newMirror(bucket);
    expect(await mirror.pullAsFormat1()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(source(p!));
    const before = mirror.snapshot();

    appendFileSync(p!.path, nextTurn(p!, LONG));
    await bucket.push([p!.cwd], { compress: true });

    expect(await mirror.pullAsFormat1()).toMatchObject({ status: 'skipped', reason: 'too-new', minReaderVersion: 2 });
    expect(mirror.snapshot()).toEqual(before);

    expect(await mirror.pull()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(source(p!));
  });

  it('still reads uploads made with the setting on when gzip shrank none of them', async () => {
    const [p] = await indexed('old-reader-plain');
    const bucket = await newBucket();
    await bucket.push([p!.cwd], { compress: false });
    appendFileSync(p!.path, INCOMPRESSIBLE);

    await bucket.push([p!.cwd], { compress: true });

    expect(bucket.manifest()).toMatchObject({ ...V1, seq: 2 });
    const mirror = newMirror(bucket);
    expect(await mirror.pullAsFormat1()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(source(p!));
  });

  it('reads the machine again once its last compressed segment is replaced', async () => {
    const [p] = await indexed('old-reader-again');
    const bucket = await newBucket();
    await bucket.push([p!.cwd], { compress: true });
    expect(bucket.manifest()).toMatchObject(V2);
    writeFileSync(p!.path, nextTurn(p!, 'rewritten'));

    await bucket.push([p!.cwd], { compress: false });

    expect(bucket.manifest()).toMatchObject(V1);
    const mirror = newMirror(bucket);
    expect(await mirror.pullAsFormat1()).toMatchObject({ status: 'updated' });
    expect(mirror.read(p!)).toBe(source(p!));
  });
});

describe('the versions of a partly committed push', () => {
  /** Refuses every segment of `size` sealed bytes, once another segment has landed. */
  function refusing(bucket: Bucket, size: number): S3Client {
    let landed!: () => void;
    const otherLanded = new Promise<void>((resolve) => (landed = resolve));
    return new Proxy(bucket.client, {
      get(target, prop) {
        if (prop === 'putObject') {
          return async (...args: Parameters<S3Client['putObject']>) => {
            const isSegment = args[0].includes('/seg/');
            if (isSegment && args[1].length === size) {
              await otherLanded;
              throw new S3Error(500, 'InternalError', 'refused');
            }
            const res = await target.putObject(...args);
            if (isSegment) landed();
            return res;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('stay 1 when the only compressed segment failed', async () => {
    const [a, b] = await indexed('partial-v1-a', 'partial-v1-b');
    const both = [a!.cwd, b!.cwd];
    const bucket = await newBucket();
    await bucket.push(both, { compress: false });
    const failedBefore = source(a!);
    const tail = nextTurn(a!, LONG);
    appendFileSync(a!.path, tail);
    appendFileSync(b!.path, INCOMPRESSIBLE);
    const client = refusing(bucket, gzipSync(tail).length + ENVELOPE_OVERHEAD);

    await expect(bucket.push(both, { client, compress: true })).rejects.toBeInstanceOf(S3Error);

    expect(bucket.manifest()).toMatchObject({ ...V1, seq: 2 });
    const mirror = newMirror(bucket);
    expect(await mirror.pullAsFormat1()).toMatchObject({ status: 'updated' });
    expect(mirror.read(a!)).toBe(failedBefore);
    expect(mirror.read(b!)).toBe(source(b!));
  });

  it('stay 2 when the plain replacement of the only compressed file failed', async () => {
    const [a, b] = await indexed('partial-v2-a', 'partial-v2-b');
    const both = [a!.cwd, b!.cwd];
    const bucket = await newBucket();
    await bucket.push([a!.cwd], { compress: true });
    const failedBefore = source(a!);
    writeFileSync(a!.path, nextTurn(a!, 'rewritten'));
    const client = refusing(bucket, Buffer.byteLength(source(a!)) + ENVELOPE_OVERHEAD);

    await expect(bucket.push(both, { client, compress: false })).rejects.toBeInstanceOf(S3Error);

    expect(bucket.manifest()).toMatchObject({ ...V2, seq: 2 });
    expect(compressionsOf(bucket, a!)).toEqual(['gzip']);
    expect(compressionsOf(bucket, b!)).toEqual([undefined]);
    const mirror = newMirror(bucket);
    expect(await mirror.pull()).toMatchObject({ status: 'updated' });
    expect(mirror.read(a!)).toBe(failedBefore);
    expect(mirror.read(b!)).toBe(source(b!));
  });
});
