import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pullAll, type MachinePullReport, type PullOptions, type PullResult } from '../src/sync/download.js';
import { seal, type SyncKeys } from '../src/sync/envelope.js';
import {
  MACHINES_PREFIX,
  MAX_SEGMENT_BYTES,
  manifestAad,
  manifestKey,
  newSegmentId,
  segmentAad,
  segmentKey,
  type Manifest,
  type ManifestFile,
} from '../src/sync/format.js';
import { STATE_FILE_NAME } from '../src/sync/mirror-fs.js';
import { readMirrorMachine } from '../src/machine.js';
import { S3Client } from '../src/sync/s3.js';
import { startFakeS3, type FakeRequest, type FakeS3 } from './fake-s3.js';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const newKeys = (): SyncKeys => ({ encKey: randomBytes(32), checkKey: randomBytes(32) });

interface FileOpts {
  agent?: string;
  root?: string;
}

/** A gzip segment; `body` replaces what is sealed, to plant a damaged one. */
interface GzipChunk {
  gzip: string;
  body?: Buffer;
}
type Chunk = string | GzipChunk;

class Writer {
  seq = 0;
  readonly files: ManifestFile[] = [];
  readonly #plain = new Map<string, Buffer>();

  constructor(
    readonly fake: FakeS3,
    readonly keys: SyncKeys,
    readonly id: string = randomUUID(),
  ) {}

  put(key: string, body: Buffer): void {
    this.fake.objects.set(key, { body, etag: `"${createHash('md5').update(body).digest('hex')}"` });
  }

  #find(relPath: string, { agent = 'claude-code', root = 'projects' }: FileOpts): ManifestFile | undefined {
    return this.files.find((f) => f.agent === agent && f.root === root && f.relPath === relPath);
  }

  #segment(chunk: Chunk, index: number): ManifestFile['segments'][number] {
    const id = newSegmentId();
    const compressed = typeof chunk !== 'string';
    const data = Buffer.from(compressed ? chunk.gzip : chunk);
    const body = compressed ? (chunk.body ?? gzipSync(data)) : data;
    this.#plain.set(id, data);
    this.put(segmentKey(this.id, id), seal(this.keys.encKey, body, segmentAad(this.id, id, index)));
    return { id, size: data.length, sha256: sha256(data), ...(compressed ? { compression: 'gzip' as const } : {}) };
  }

  set(relPath: string, chunks: Chunk[], opts: FileOpts = {}): ManifestFile {
    this.remove(relPath, opts);
    const all = Buffer.from(chunks.map((c) => (typeof c === 'string' ? c : c.gzip)).join(''));
    const file: ManifestFile = {
      agent: opts.agent ?? 'claude-code',
      root: opts.root ?? 'projects',
      relPath,
      size: all.length,
      mtimeMs: 1_765_000_000_000 + this.files.length * 1000,
      sha256: sha256(all),
      segments: chunks.map((c, i) => this.#segment(c, i)),
    };
    this.files.push(file);
    return file;
  }

  append(relPath: string, chunk: Chunk, opts: FileOpts = {}): void {
    const file = this.#find(relPath, opts)!;
    const segment = this.#segment(chunk, file.segments.length);
    file.segments.push(segment);
    file.size += segment.size;
    file.sha256 = sha256(this.content(relPath, opts));
    file.mtimeMs += 1000;
  }

  remove(relPath: string, opts: FileOpts = {}): void {
    const file = this.#find(relPath, opts);
    if (file) this.files.splice(this.files.indexOf(file), 1);
  }

  content(relPath: string, opts: FileOpts = {}): string {
    const file = this.#find(relPath, opts)!;
    return Buffer.concat(file.segments.map((s) => this.#plain.get(s.id)!)).toString();
  }

  manifest(patch: Partial<Manifest> = {}): Manifest {
    const version = this.files.some((f) => f.segments.some((s) => s.compression)) ? 2 : 1;
    return {
      formatVersion: version,
      minReaderVersion: version,
      seq: this.seq,
      writtenAt: new Date().toISOString(),
      machine: { id: this.id, name: 'laptop', installNonce: 'nonce', home: '/Users/me' },
      projects: [],
      files: this.files.map((f) => ({ ...f, segments: [...f.segments] })),
      ...patch,
    };
  }

  push(patch: Partial<Manifest> = {}, raw?: unknown): Buffer {
    this.seq++;
    const json = JSON.stringify(raw ?? this.manifest(patch));
    const sealed = seal(this.keys.encKey, Buffer.from(json), manifestAad(this.id));
    this.put(manifestKey(this.id), sealed);
    return sealed;
  }
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split(sep).join('/');
      if (e.isDirectory()) {
        out[`${rel}/`] = '';
        walk(p);
      } else out[rel] = e.isSymbolicLink() ? '<symlink>' : readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

describe('sync download', () => {
  let fake: FakeS3;
  let client: S3Client;
  let work: string;
  let mirrorDir: string;
  let keys: SyncKeys;
  const LOCAL = randomUUID();

  const makeClient = (timeoutMs?: number) =>
    new S3Client(
      {
        endpoint: fake.endpoint,
        region: fake.region,
        bucket: fake.bucket,
        accessKeyId: fake.accessKeyId,
        secretAccessKey: fake.secretAccessKey,
      },
      { timeoutMs },
    );

  beforeEach(async () => {
    fake = await startFakeS3();
    client = makeClient();
    work = mkdtempSync(join(tmpdir(), 'claudescope-sync-dl-'));
    mirrorDir = join(work, 'mirror');
    keys = newKeys();
  });
  afterEach(async () => {
    await fake.close();
    rmSync(work, { recursive: true, force: true });
  });

  const pull = (opts: Partial<PullOptions> = {}) =>
    pullAll({ client, keys, localMachineId: LOCAL, mirrorDir, ...opts });

  const machineReport = (res: PullResult, id: string): MachinePullReport => {
    if (res.status !== 'done') throw new Error(`pull failed: ${res.error}`);
    const r = res.machines.find((m) => m.machineId === id);
    if (!r) throw new Error(`no report for ${id}`);
    return r;
  };

  const pullOne = async (w: Writer, opts: Partial<PullOptions> = {}) => machineReport(await pull(opts), w.id);

  const file = (w: Writer, relPath: string, agent = 'claude-code', root = 'projects') =>
    join(mirrorDir, w.id, agent, root, ...relPath.split('/'));
  const read = (w: Writer, relPath: string) => readFileSync(file(w, relPath), 'utf8');

  const resetRequests = () => fake.requests.splice(0);
  const segmentGets = () =>
    fake.requests.filter((r) => r.method === 'GET' && r.key?.includes('/seg/')).map((r) => r.key);
  const manifestGets = (w: Writer) => fake.requests.filter((r) => r.method === 'GET' && r.key === manifestKey(w.id));
  const segKeysOf = (w: Writer, relPath: string) =>
    w.files.find((f) => f.relPath === relPath)!.segments.map((s) => segmentKey(w.id, s.id));
  const isSegOf = (w: Writer, relPath: string) => {
    const segKeys = new Set(segKeysOf(w, relPath));
    return (r: FakeRequest) => r.method === 'GET' && r.key !== undefined && segKeys.has(r.key);
  };

  it('a second pull is one 304 and fetches nothing; an unrelated manifest change fetches no segment of untouched files', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a1\n', 'a2\n']);
    w.set('p/b.jsonl', ['b1\n']);
    w.push();
    const first = await pullOne(w);
    expect(first).toMatchObject({ status: 'updated', counts: { filesWritten: 2, filesPruned: 0 } });
    expect(read(w, 'p/a.jsonl')).toBe('a1\na2\n');
    expect(lstatSync(file(w, 'p/a.jsonl')).mtimeMs).toBe(w.files[0]!.mtimeMs);

    resetRequests();
    const second = await pullOne(w);
    expect(second).toMatchObject({ status: 'unchanged', counts: { filesWritten: 0, bytesDownloaded: 0 } });
    expect(fake.requests.map((r) => r.key ?? 'LIST')).toEqual(['LIST', manifestKey(w.id)]);

    w.set('p/c.jsonl', ['c1\n']);
    w.push();
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
    expect(segmentGets()).toEqual(segKeysOf(w, 'p/c.jsonl'));
  });

  it("machine.json carries the writer's home; an unusable home is left out and the machine stays readable", async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.push();
    await pullOne(w);
    const machineJson = () => JSON.parse(readFileSync(join(mirrorDir, w.id, 'machine.json'), 'utf8'));
    expect(machineJson()).toEqual({ id: w.id, name: 'laptop', home: '/Users/me' });

    w.push({ machine: { id: w.id, name: 'laptop', installNonce: 'nonce', home: 'relative/home' } });
    await pullOne(w);
    expect(machineJson()).toEqual({ id: w.id, name: 'laptop' });
    expect(readMirrorMachine(join(mirrorDir, w.id), w.id)).toEqual({ id: w.id, name: 'laptop' });
  });

  it('an appended file fetches only its new segment', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['l1\n', 'l2\n']);
    w.push();
    await pullOne(w);
    w.append('p/a.jsonl', 'l3\n');
    w.push();
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
    expect(segmentGets()).toEqual([segKeysOf(w, 'p/a.jsonl')[2]]);
    expect(read(w, 'p/a.jsonl')).toBe('l1\nl2\nl3\n');
  });

  it('a file dropped from the manifest is pruned; a case-only rename is not', async () => {
    const w = new Writer(fake, keys);
    w.set('p/keep.jsonl', ['k']);
    w.set('p/drop.jsonl', ['d']);
    w.set('p/Case.jsonl', ['c']);
    w.push();
    await pullOne(w);
    w.remove('p/drop.jsonl');
    w.remove('p/Case.jsonl');
    w.set('p/case.jsonl', ['c']);
    w.push();
    const r = await pullOne(w);
    expect(r.status).toBe('updated');
    const names = readdirSync(join(mirrorDir, w.id, 'claude-code', 'projects', 'p'));
    expect(names.map((n) => n.toLowerCase()).sort()).toEqual(['case.jsonl', 'keep.jsonl']);
    expect(read(w, 'p/case.jsonl')).toBe('c');
    expect(read(w, 'p/keep.jsonl')).toBe('k');
    resetRequests();
    expect((await pullOne(w)).status).toBe('unchanged');
    expect(segmentGets()).toEqual([]);
  });

  it('a file that becomes a directory, and a directory that becomes a file, converge in one pass', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a', ['file a']);
    w.set('p/d/x', ['file x']);
    w.push();
    await pullOne(w);
    w.remove('p/a');
    w.set('p/a/b', ['file b']);
    w.remove('p/d/x');
    w.set('p/d', ['file d']);
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 2, filesPruned: 2 } });
    expect(read(w, 'p/a/b')).toBe('file b');
    expect(lstatSync(file(w, 'p/d')).isFile()).toBe(true);
    expect(read(w, 'p/d')).toBe('file d');
    resetRequests();
    expect((await pullOne(w)).status).toBe('unchanged');
    expect(segmentGets()).toEqual([]);
  });

  it('one failed segment of several: verified files stay, nothing is pruned, and the next pass fetches only what is left', async () => {
    const w = new Writer(fake, keys);
    for (const n of [1, 2, 3, 4]) w.set(`p/f${n}.jsonl`, [`old ${n}`]);
    w.set('p/drop.jsonl', ['drop']);
    w.push();
    await pullOne(w);
    for (const n of [1, 2, 3, 4]) w.set(`p/f${n}.jsonl`, [`new ${n} `, 'part two']);
    w.remove('p/drop.jsonl');
    w.push();

    fake.failNext({ status: 500, code: 'InternalError' }, isSegOf(w, 'p/f3.jsonl'));
    const failed = await pullOne(w);
    expect(failed).toMatchObject({ status: 'skipped', reason: 'segment-fetch', counts: { filesPruned: 0 } });
    for (const n of [1, 2, 4]) expect(read(w, `p/f${n}.jsonl`)).toBe(`new ${n} part two`);
    expect(read(w, 'p/f3.jsonl')).toBe('old 3');
    expect(read(w, 'p/drop.jsonl')).toBe('drop');
    const state = JSON.parse(readFileSync(join(mirrorDir, w.id, STATE_FILE_NAME), 'utf8'));
    expect({ seq: state.seq, etag: state.etag }).toEqual({ seq: 1, etag: null });

    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1, filesPruned: 1 } });
    expect(segmentGets()).toEqual(segKeysOf(w, 'p/f3.jsonl'));
    expect(read(w, 'p/f3.jsonl')).toBe('new 3 part two');
    expect(existsSync(file(w, 'p/drop.jsonl'))).toBe(false);
  });

  it('a transport error stops the lanes from taking new files; a bad file does not', async () => {
    const w = new Writer(fake, keys);
    for (let n = 0; n < 12; n++) w.set(`p/f${n}.jsonl`, [`file ${n}`]);
    w.push();
    let mode: 'fail' | 'stall' | 'off' = 'fail';
    const segmentGet = (r: FakeRequest) => r.method === 'GET' && r.key !== undefined && r.key.includes('/seg/');
    for (let n = 0; n < 12; n++) {
      fake.failNext({ status: 500, code: 'InternalError' }, (r) => mode === 'fail' && segmentGet(r));
      fake.stallNext((r) => mode === 'stall' && segmentGet(r));
    }
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'segment-fetch' });
    expect(segmentGets().length).toBeLessThanOrEqual(4);

    mode = 'stall';
    resetRequests();
    expect(await pullOne(w, { client: makeClient(200) })).toMatchObject({ status: 'skipped', reason: 'segment-fetch' });
    expect(segmentGets().length).toBeLessThanOrEqual(4);
    mode = 'off';

    const bad = new Writer(fake, keys);
    for (let n = 0; n < 12; n++) bad.set(`p/f${n}.jsonl`, [`file ${n}`]);
    bad.files[0]!.sha256 = 'f'.repeat(64);
    bad.push();
    expect(await pullOne(bad, { client: makeClient() })).toMatchObject({
      status: 'skipped',
      reason: 'hash-mismatch',
      counts: { filesWritten: 11 },
    });
  });

  it('too little free space skips the machine before anything is created or changed', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a'.repeat(1000)]);
    w.push();
    let free = Number.MAX_SAFE_INTEGER;
    const freeBytes = async () => free;
    await pullOne(w, { freeBytes });

    const margin = 256 * 1024 * 1024;
    const fresh = new Writer(fake, keys);
    for (let n = 0; n < 6; n++) fresh.set(`p/f${n}.jsonl`, ['x'.repeat(100 * (n + 1))]);
    fresh.push();
    w.append('p/a.jsonl', 'b'.repeat(10));
    w.push();
    free = margin + 2100 + 1800 - 1;
    const res = await pull({ freeBytes });
    expect(machineReport(res, fresh.id)).toMatchObject({ status: 'skipped', reason: 'disk-space' });
    expect(machineReport(res, w.id)).toMatchObject({ status: 'updated' });
    expect(existsSync(join(mirrorDir, fresh.id))).toBe(false);

    w.append('p/a.jsonl', 'c'.repeat(10));
    w.push();
    const settled = snapshot(mirrorDir);
    free = margin + 10 + 1020 - 1;
    expect(machineReport(await pull({ freeBytes }), w.id)).toMatchObject({ status: 'skipped', reason: 'disk-space' });
    expect(snapshot(mirrorDir)).toEqual(settled);

    free = margin + 10 + 1020;
    expect(machineReport(await pull({ freeBytes }), w.id)).toMatchObject({ status: 'updated' });
  });

  it('a file whose content is unchanged but whose mtime moved gets the new mtime, not a download', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.push();
    await pullOne(w);
    w.files[0]!.mtimeMs += 60_000;
    w.push();
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'unchanged', counts: { filesWritten: 0 } });
    expect(segmentGets()).toEqual([]);
    expect(lstatSync(file(w, 'p/a.jsonl')).mtimeMs).toBe(w.files[0]!.mtimeMs);
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'unchanged', counts: { bytesDownloaded: 0 } });
  });

  it('a stalled GET leaves no partial file in any connector dir', async () => {
    const w = new Writer(fake, keys);
    w.set('p/small.jsonl', ['small']);
    w.set('p/big.jsonl', ['x'.repeat(64 * 1024), 'y'.repeat(64 * 1024)]);
    w.push();
    fake.stallNext(isSegOf(w, 'p/big.jsonl'));
    const r = await pullOne(w, { client: makeClient(300) });
    expect(r).toMatchObject({ status: 'skipped', reason: 'segment-fetch' });
    const snap = snapshot(join(mirrorDir, w.id));
    const files = Object.keys(snap).filter((k) => !k.endsWith('/'));
    expect(files.sort()).toEqual([STATE_FILE_NAME, 'claude-code/projects/p/small.jsonl', 'machine.json'].sort());
    expect(snap['claude-code/projects/p/small.jsonl']).toBe('small');
  });

  it('a crash mid-pass (junk staging, old state, some files already new, a prune half done) converges', async () => {
    const w = new Writer(fake, keys);
    for (const n of ['keep', 'chg1', 'chg2', 'gone1', 'gone2']) w.set(`p/${n}.jsonl`, [`${n} v1`]);
    w.push();
    await pullOne(w);
    const machineDir = join(mirrorDir, w.id);
    mkdirSync(join(machineDir, 'future-agent', 'r'), { recursive: true });
    writeFileSync(join(machineDir, 'future-agent', 'r', 'f'), 'unknown agent');
    mkdirSync(join(machineDir, 'claude-code', 'other-root'), { recursive: true });
    writeFileSync(join(machineDir, 'claude-code', 'other-root', 'f'), 'unknown root');

    w.set('p/chg1.jsonl', ['chg1 v2']);
    w.set('p/chg2.jsonl', ['chg2 v2']);
    w.remove('p/gone1.jsonl');
    w.remove('p/gone2.jsonl');
    w.set('p/new.jsonl', ['new v2']);
    w.push();

    writeFileSync(file(w, 'p/chg1.jsonl'), 'chg1 v2');
    unlinkSync(file(w, 'p/gone1.jsonl'));
    mkdirSync(join(machineDir, '.staging', 'nested'), { recursive: true });
    writeFileSync(join(machineDir, '.staging', 'deadbeef'), 'half a file');
    writeFileSync(join(machineDir, '.staging', 'nested', 'x'), 'junk');
    writeFileSync(join(machineDir, '.0123456789abcdef.tmp'), 'a torn state write');

    expect((await pullOne(w)).status).toBe('updated');
    const snap = snapshot(machineDir);
    expect(snap).toEqual({
      [STATE_FILE_NAME]: snap[STATE_FILE_NAME],
      'machine.json': snap['machine.json'],
      'claude-code/': '',
      'claude-code/other-root/': '',
      'claude-code/other-root/f': 'unknown root',
      'claude-code/projects/': '',
      'claude-code/projects/p/': '',
      'claude-code/projects/p/keep.jsonl': 'keep v1',
      'claude-code/projects/p/chg1.jsonl': 'chg1 v2',
      'claude-code/projects/p/chg2.jsonl': 'chg2 v2',
      'claude-code/projects/p/new.jsonl': 'new v2',
      'future-agent/': '',
      'future-agent/r/': '',
      'future-agent/r/f': 'unknown agent',
    });
    expect(JSON.parse(snap[STATE_FILE_NAME]!).seq).toBe(2);
  });

  it('a failed list prunes nothing; a wrong key is decrypt; a too-new manifest writes nothing; a lower seq is rollback', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.set('p/b.jsonl', ['b']);
    w.push();
    await pullOne(w);
    w.remove('p/b.jsonl');
    w.push();
    const before = snapshot(mirrorDir);

    fake.failNext({ status: 500, code: 'InternalError' }, (r) => r.key === undefined);
    expect(await pull()).toMatchObject({ status: 'failed' });
    expect(snapshot(mirrorDir)).toEqual(before);

    expect(await pullOne(w, { keys: newKeys() })).toMatchObject({ status: 'skipped', reason: 'decrypt' });
    expect(snapshot(mirrorDir)).toEqual(before);

    const newer = new Writer(fake, keys);
    newer.set('p/x.jsonl', ['x']);
    newer.push({ formatVersion: 3, minReaderVersion: 3 });
    const res = await pull();
    expect(machineReport(res, newer.id)).toMatchObject({ status: 'skipped', reason: 'too-new', minReaderVersion: 3 });
    expect(existsSync(join(mirrorDir, newer.id))).toBe(false);
    expect(machineReport(res, w.id).counts.filesPruned).toBe(1);

    w.seq = 0;
    w.set('p/c.jsonl', ['c']);
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'rollback', storedSeq: 2, manifestSeq: 1 });
    expect(read(w, 'p/a.jsonl')).toBe('a');
    expect(existsSync(file(w, 'p/c.jsonl'))).toBe(false);
  });

  it('a too-new manifest for an already-mirrored machine prunes nothing and leaves its files and state as they were', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.set('p/b.jsonl', ['b']);
    w.push();
    await pullOne(w);
    const before = snapshot(join(mirrorDir, w.id));
    w.remove('p/b.jsonl');
    w.set('p/a.jsonl', ['a2']);
    w.push({ formatVersion: 3, minReaderVersion: 3 });
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'too-new', counts: { filesPruned: 0 } });
    expect(snapshot(join(mirrorDir, w.id))).toEqual(before);
  });

  it('a 404 manifest or a decrypt error on a new machine creates no directory', async () => {
    const pending = new Writer(fake, keys);
    pending.set('p/a.jsonl', ['segments land before the manifest']);
    const foreign = new Writer(fake, newKeys());
    foreign.set('p/a.jsonl', ['a']);
    foreign.push();
    const res = await pull();
    expect(machineReport(res, pending.id)).toMatchObject({ status: 'skipped', reason: 'no-manifest' });
    expect(machineReport(res, foreign.id)).toMatchObject({ status: 'skipped', reason: 'decrypt' });
    expect(existsSync(mirrorDir)).toBe(false);
  });

  it('a segment 404 refetches the manifest once: a newer one succeeds, the same one or a second 404 skips', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['v1']);
    w.push();
    const stale = segKeysOf(w, 'p/a.jsonl')[0]!;
    fake.onRequest = (r) => {
      if (r.key !== stale) return;
      fake.onRequest = undefined;
      w.set('p/a.jsonl', ['v2']);
      w.push();
      fake.objects.delete(stale);
    };
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
    expect(read(w, 'p/a.jsonl')).toBe('v2');
    expect(manifestGets(w)).toHaveLength(2);

    w.set('p/b.jsonl', ['b']);
    w.push();
    fake.objects.delete(segKeysOf(w, 'p/b.jsonl')[0]!);
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'segment-fetch' });
    expect(manifestGets(w)).toHaveLength(2);

    const missing = segKeysOf(w, 'p/b.jsonl')[0]!;
    fake.onRequest = (r) => {
      if (r.key !== missing) return;
      fake.onRequest = undefined;
      w.set('p/b.jsonl', ['b2']);
      w.push();
      fake.objects.delete(segKeysOf(w, 'p/b.jsonl')[0]!);
    };
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'segment-fetch' });
    expect(manifestGets(w)).toHaveLength(2);
    expect(existsSync(file(w, 'p/b.jsonl'))).toBe(false);
  });

  it('a wrong sha256 is hash-mismatch with no rename', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']).sha256 = 'f'.repeat(64);
    w.set('p/b.jsonl', ['b']).segments[0]!.sha256 = 'f'.repeat(64);
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'hash-mismatch' });
    expect(existsSync(file(w, 'p/a.jsonl'))).toBe(false);
    expect(existsSync(file(w, 'p/b.jsonl'))).toBe(false);
    expect(existsSync(join(mirrorDir, w.id, '.staging'))).toBe(false);
  });

  it('an appended file of plain and compressed segments fetches only the new one, whichever kind it is', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['plain 1\n', { gzip: 'gzip 2\n' }]);
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
    expect(read(w, 'p/a.jsonl')).toBe('plain 1\ngzip 2\n');

    let content = 'plain 1\ngzip 2\n';
    for (const chunk of ['plain 3\n', { gzip: 'gzip 4\n' }]) {
      w.append('p/a.jsonl', chunk);
      content += typeof chunk === 'string' ? chunk : chunk.gzip;
      w.push();
      resetRequests();
      expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
      expect(segmentGets()).toEqual([segKeysOf(w, 'p/a.jsonl').at(-1)]);
      expect(read(w, 'p/a.jsonl')).toBe(content);
    }
  });

  it.each([
    ['decompresses to more than the limit', gzipSync(Buffer.alloc(MAX_SEGMENT_BYTES + 1))],
    ['is not gzip', Buffer.from('new content')],
    ['is cut short', gzipSync('new content').subarray(0, -4)],
    ['decompresses to other content of the same size', gzipSync('bad content')],
    ['is empty', Buffer.alloc(0)],
  ])('a compressed segment that %s is hash-mismatch, and only its file is left as it was', async (_, body) => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['old content']);
    w.push();
    await pullOne(w);
    w.set('p/a.jsonl', [{ gzip: 'new content', body }]);
    w.set('p/new.jsonl', [{ gzip: 'new content', body }]);
    w.set('p/good.jsonl', [{ gzip: 'good content' }]);
    w.push();

    expect(await pullOne(w)).toMatchObject({
      status: 'skipped',
      reason: 'hash-mismatch',
      counts: { filesWritten: 1 },
    });

    expect(read(w, 'p/a.jsonl')).toBe('old content');
    expect(existsSync(file(w, 'p/new.jsonl'))).toBe(false);
    expect(read(w, 'p/good.jsonl')).toBe('good content');
    expect(existsSync(join(mirrorDir, w.id, '.staging'))).toBe(false);
  });

  it("machine A's manifest under B's prefix, and swapped segments, are rejected", async () => {
    const a = new Writer(fake, keys);
    a.set('p/a.jsonl', ['a']);
    const sealedA = a.push();
    const b = new Writer(fake, keys);
    b.put(manifestKey(b.id), sealedA);
    const c = new Writer(fake, keys);
    c.put(
      manifestKey(c.id),
      seal(keys.encKey, Buffer.from(JSON.stringify(a.manifest())), manifestAad(c.id)),
    );
    const d = new Writer(fake, keys);
    d.set('p/two.jsonl', ['seg one', 'seg two']);
    d.push();
    const [k0, k1] = segKeysOf(d, 'p/two.jsonl') as [string, string];
    const [o0, o1] = [fake.objects.get(k0)!, fake.objects.get(k1)!];
    fake.objects.set(k0, o1);
    fake.objects.set(k1, o0);

    const res = await pull();
    expect(machineReport(res, a.id).status).toBe('updated');
    expect(machineReport(res, b.id)).toMatchObject({ status: 'skipped', reason: 'decrypt' });
    expect(machineReport(res, c.id)).toMatchObject({ status: 'skipped', reason: 'invalid' });
    expect(machineReport(res, d.id)).toMatchObject({ status: 'skipped', reason: 'decrypt' });
    expect(existsSync(join(mirrorDir, b.id))).toBe(false);
    expect(existsSync(join(mirrorDir, c.id))).toBe(false);
    expect(existsSync(file(d, 'p/two.jsonl'))).toBe(false);
  });

  it('rejects ../ and absolute paths and malformed or uppercase prefixes; writes only owner-only files inside mirror/', async () => {
    for (const relPath of ['../escape.jsonl', '/etc/escape.jsonl', 'p/../../escape.jsonl']) {
      const bad = new Writer(fake, keys);
      bad.set('p/ok.jsonl', ['ok']);
      bad.push({}, { ...bad.manifest(), files: [{ ...bad.files[0]!, relPath }] });
      expect(await pullOne(bad), relPath).toMatchObject({ status: 'skipped', reason: 'invalid' });
      expect(existsSync(join(mirrorDir, bad.id)), relPath).toBe(false);
    }
    const upper = randomUUID().toUpperCase();
    for (const prefix of [upper, 'not-a-machine', `${randomUUID()}x`]) {
      fake.objects.set(`${MACHINES_PREFIX}${prefix}/manifest`, { body: Buffer.from('x'), etag: '"x"' });
    }
    const good = new Writer(fake, keys);
    good.set('p/a.jsonl', ['a']);
    good.set('p/deep/er/b.jsonl', ['b']);
    good.set('..p/..c.jsonl', ['dots are not ..']);
    good.push();
    resetRequests();
    const res = await pull();
    expect(res).toMatchObject({ status: 'done', invalidPrefixes: 3 });
    expect(machineReport(res, good.id)).toMatchObject({ status: 'updated', counts: { filesWritten: 3 } });
    expect(read(good, '..p/..c.jsonl')).toBe('dots are not ..');
    const asked = fake.requests.map((r) => r.key ?? '');
    expect(asked.filter((k) => k.includes(upper) || k.includes('not-a-machine') || /[0-9a-f]x\//.test(k))).toEqual([]);
    expect(readdirSync(mirrorDir)).toEqual([good.id]);

    expect(readdirSync(work)).toEqual(['mirror']);
    const walk = (dir: string) => {
      expect(lstatSync(dir).mode & 0o777, dir).toBe(0o700);
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else expect(lstatSync(p).mode & 0o777, p).toBe(0o600);
      }
    };
    if (process.platform !== 'win32') walk(mirrorDir);
  });

  it('refuses to write through a symlinked dir under mirror/', async () => {
    const outside = join(work, 'outside');
    mkdirSync(outside);
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.push();
    await pullOne(w);
    const projectDir = join(mirrorDir, w.id, 'claude-code', 'projects', 'p');
    rmSync(projectDir, { recursive: true });
    symlinkSync(outside, projectDir);
    w.set('p/b.jsonl', ['b']);
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'write' });
    expect(readdirSync(outside)).toEqual([]);

    const linked = new Writer(fake, keys);
    linked.set('p/a.jsonl', ['a']);
    linked.push();
    symlinkSync(outside, join(mirrorDir, linked.id));
    expect(await pullOne(linked)).toMatchObject({ status: 'skipped', reason: 'write' });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('an mtime-only change never retimes a file through a symlinked dir', async () => {
    const outside = join(work, 'outside-mtime');
    mkdirSync(outside);
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.push();
    await pullOne(w);
    const projectDir = join(mirrorDir, w.id, 'claude-code', 'projects', 'p');
    renameSync(projectDir, join(outside, 'p'));
    symlinkSync(join(outside, 'p'), projectDir);
    const before = lstatSync(join(outside, 'p', 'a.jsonl')).mtimeMs;
    w.files[0]!.mtimeMs += 60_000;
    w.push();
    expect(await pullOne(w)).toMatchObject({ status: 'skipped', reason: 'write' });
    expect(lstatSync(join(outside, 'p', 'a.jsonl')).mtimeMs).toBe(before);
  });

  it('a corrupt state gives a full pass', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a1', 'a2']);
    w.set('p/b.jsonl', ['b']);
    w.push();
    await pullOne(w);
    writeFileSync(join(mirrorDir, w.id, STATE_FILE_NAME), '{"schema":1,"files":');
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 2 } });
    expect(segmentGets().sort()).toEqual([...segKeysOf(w, 'p/a.jsonl'), ...segKeysOf(w, 'p/b.jsonl')].sort());
    resetRequests();
    expect((await pullOne(w)).status).toBe('unchanged');
    expect(segmentGets()).toEqual([]);
  });

  it('a changed reader fingerprint refetches the manifest and fetches no segment of unchanged files', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    const sealed = w.push();
    await pullOne(w);
    const statePath = join(mirrorDir, w.id, STATE_FILE_NAME);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, fingerprint: 'claude-code/projects' }));
    resetRequests();
    expect(await pullOne(w)).toMatchObject({
      status: 'unchanged',
      counts: { filesWritten: 0, bytesDownloaded: sealed.length },
    });
    expect(segmentGets()).toEqual([]);
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'unchanged', counts: { bytesDownloaded: 0 } });
  });

  it('a deleted mirror file is restored despite a 304', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.set('p/b.jsonl', ['b1', 'b2']);
    w.push();
    await pullOne(w);
    unlinkSync(file(w, 'p/b.jsonl'));
    resetRequests();
    expect(await pullOne(w)).toMatchObject({ status: 'updated', counts: { filesWritten: 1 } });
    expect(manifestGets(w)).toHaveLength(2);
    expect(segmentGets()).toEqual(segKeysOf(w, 'p/b.jsonl'));
    expect(read(w, 'p/b.jsonl')).toBe('b1b2');
  });

  it("an unknown agent's file is counted, not written, not a failure; the local machine is never pulled", async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a']);
    w.set('x.jsonl', ['x'], { agent: 'future-agent', root: 'sessions' });
    w.set('y.jsonl', ['y'], { agent: 'claude-code', root: 'future-root' });
    w.push();
    const local = new Writer(fake, keys, LOCAL);
    local.set('p/mine.jsonl', ['mine']);
    local.push();
    const res = await pull();
    expect(machineReport(res, w.id)).toMatchObject({
      status: 'updated',
      counts: { filesWritten: 1, filesIgnored: 2 },
    });
    expect(readdirSync(join(mirrorDir, w.id)).sort()).toEqual([STATE_FILE_NAME, 'claude-code', 'machine.json'].sort());
    expect(readdirSync(join(mirrorDir, w.id, 'claude-code'))).toEqual(['projects']);
    expect(res.status === 'done' && res.machines.some((m) => m.machineId === LOCAL)).toBe(false);
    expect(fake.requests.some((r) => r.key?.includes(LOCAL))).toBe(false);
    expect(existsSync(join(mirrorDir, LOCAL))).toBe(false);
  });

  it('a mirrored machine gone from the bucket is reported absent and kept; concurrent calls share one pass', async () => {
    const gone = randomUUID();
    mkdirSync(join(mirrorDir, gone, 'claude-code', 'projects'), { recursive: true });
    writeFileSync(join(mirrorDir, gone, 'machine.json'), JSON.stringify({ id: gone, name: 'old' }));
    const first = pull();
    const second = pull();
    expect(second).toBe(first);
    const res = await first;
    expect(machineReport(res, gone)).toMatchObject({ status: 'absent' });
    expect(existsSync(join(mirrorDir, gone, 'machine.json'))).toBe(true);
    expect(fake.requests.filter((r) => r.key === undefined)).toHaveLength(1);
  });

  it('an excluded machine is neither pulled nor reported, in the bucket or already mirrored', async () => {
    const kept = new Writer(fake, keys);
    kept.set('p/a.jsonl', ['a']);
    kept.push();
    const forgotten = new Writer(fake, keys);
    forgotten.set('p/b.jsonl', ['b']);
    forgotten.push();
    const mirroredGone = randomUUID();
    mkdirSync(join(mirrorDir, mirroredGone, 'claude-code', 'projects'), { recursive: true });
    writeFileSync(join(mirrorDir, mirroredGone, 'machine.json'), JSON.stringify({ id: mirroredGone, name: 'old' }));
    const res = await pull({ exclude: new Set([forgotten.id, mirroredGone]) });
    expect(machineReport(res, kept.id)).toMatchObject({ status: 'updated' });
    expect(res.status === 'done' && res.machines.map((m) => m.machineId)).toEqual([kept.id]);
    expect(existsSync(join(mirrorDir, forgotten.id))).toBe(false);
    expect(fake.requests.some((r) => r.key?.includes(forgotten.id))).toBe(false);
  });

  it('an abort stops the pass before the next S3 call', async () => {
    const w = new Writer(fake, keys);
    w.set('p/a.jsonl', ['a1', 'a2']);
    w.push();
    const ac = new AbortController();
    ac.abort();
    expect(await pull({ signal: ac.signal })).toEqual({ status: 'failed', error: 'aborted' });

    const mid = new AbortController();
    const first = segKeysOf(w, 'p/a.jsonl')[0];
    fake.onRequest = (r) => {
      if (r.key === first) mid.abort();
    };
    resetRequests();
    expect(await pullOne(w, { signal: mid.signal })).toMatchObject({ status: 'skipped', reason: 'aborted' });
    expect(segmentGets()).toEqual([first]);
    expect(existsSync(file(w, 'p/a.jsonl'))).toBe(false);
  });
});
