/**
 * Mirror-side file operations of the sync download, without S3: target
 * resolution against symlinks and type changes, the prune's scope, staged
 * files, and the state file's tolerance of damage.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readMirrorMachine } from '../src/machine.js';
import {
  MirrorHashMismatchError,
  STATE_FILE_NAME,
  StagedFile,
  SyncStateBook,
  UnsafeMirrorPathError,
  commitStaged,
  emptySyncState,
  ensureMachineDir,
  ensureStaging,
  mirrorKey,
  pruneMirror,
  readSyncState,
  resolveTarget,
  writeMachineFile,
  type KnownRoots,
  type MirrorFileState,
} from '../src/sync/mirror-fs.js';

const known: KnownRoots = new Map([
  ['claude-code', new Set(['projects'])],
  ['antigravity', new Set(['cli', 'app'])],
]);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('mirror fs', () => {
  let work: string;
  let mirrorDir: string;
  const id = randomUUID();
  let machineDir: string;
  let root: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'claudescope-mirror-fs-'));
    mirrorDir = join(work, 'mirror');
    machineDir = join(mirrorDir, id);
    root = join(machineDir, 'claude-code', 'projects');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const put = (path: string, content = 'x') => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  };
  const target = (relPath: string, agent = 'claude-code', rootName = 'projects') =>
    resolveTarget(mirrorDir, id, { agent, root: rootName, relPath }, known);

  it('resolves targets: unknown roots are ignored, a file in the way or a dir at the target is blocked, a symlink throws', async () => {
    expect(await target('a.jsonl', 'future-agent')).toEqual({ kind: 'ignored' });
    expect(await target('a.jsonl', 'claude-code', 'other')).toEqual({ kind: 'ignored' });
    expect(await target('p/a.jsonl')).toEqual({ kind: 'ready', path: join(root, 'p', 'a.jsonl') });
    expect(await target('..p/..a.jsonl')).toEqual({ kind: 'ready', path: join(root, '..p', '..a.jsonl') });

    put(join(root, 'f'));
    expect((await target('f/a.jsonl')).kind).toBe('blocked');
    mkdirSync(join(root, 'd'));
    expect((await target('d')).kind).toBe('blocked');

    const outside = join(work, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'link'));
    await expect(target('link/a.jsonl')).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    put(join(machineDir, 'antigravity'));
    await expect(target('a.jsonl', 'antigravity', 'cli')).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    await expect(target('../a.jsonl')).rejects.toBeInstanceOf(UnsafeMirrorPathError);
  });

  it('a symlinked mirror or machine dir is refused before anything is created or chmod-ed through it', async () => {
    const outside = join(work, 'outside');
    mkdirSync(outside);
    chmodSync(outside, 0o755);
    mkdirSync(mirrorDir);
    symlinkSync(outside, machineDir);
    await expect(target('a.jsonl')).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    await expect(ensureMachineDir(mirrorDir, id)).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    expect(readdirSync(outside)).toEqual([]);

    rmSync(mirrorDir, { recursive: true });
    symlinkSync(outside, mirrorDir);
    await expect(target('a.jsonl')).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    await expect(ensureMachineDir(mirrorDir, id)).rejects.toBeInstanceOf(UnsafeMirrorPathError);
    expect(readdirSync(outside)).toEqual([]);
    if (process.platform !== 'win32') expect(lstatSync(outside).mode & 0o777).toBe(0o755);
  });

  it('prunes only unnamed entries under known roots, keeps a case-variant of a kept file, and removes emptied dirs', async () => {
    put(join(root, 'p', 'keep.jsonl'));
    put(join(root, 'p', 'drop.jsonl'));
    put(join(root, 'p', 'sub', 'deep', 'drop.jsonl'));
    put(join(root, 'q', 'Kept.jsonl'));
    const outside = join(work, 'outside');
    put(join(outside, 'secret'));
    symlinkSync(outside, join(root, 'p', 'link'));
    put(join(machineDir, 'antigravity', 'cli', 'drop'));
    put(join(machineDir, 'antigravity', 'unknown-root', 'f'));
    put(join(machineDir, 'future-agent', 'r', 'f'));
    put(join(machineDir, '.staging', 'junk'));
    put(join(machineDir, STATE_FILE_NAME));
    put(join(machineDir, 'machine.json'));

    const keep = new Map([
      [mirrorKey('claude-code', 'projects', 'p/keep.jsonl'), join(root, 'p', 'keep.jsonl')],
      // Named in another case: on a case-insensitive FS it is the same file and must stay.
      [mirrorKey('claude-code', 'projects', 'q/kept.jsonl'), join(root, 'q', 'kept.jsonl')],
    ]);
    const sameFileOnThisFs = existsSync(join(root, 'q', 'kept.jsonl'));
    const pruned = await pruneMirror(machineDir, known, keep);

    expect(readdirSync(join(root, 'p'))).toEqual(['keep.jsonl']);
    expect(existsSync(join(root, 'q', 'Kept.jsonl'))).toBe(sameFileOnThisFs);
    expect(pruned).toBe(sameFileOnThisFs ? 4 : 5);
    expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('x');
    expect(readdirSync(join(machineDir, 'antigravity', 'cli'))).toEqual([]);
    for (const kept of [
      join(machineDir, 'antigravity', 'unknown-root', 'f'),
      join(machineDir, 'future-agent', 'r', 'f'),
      join(machineDir, '.staging', 'junk'),
      join(machineDir, STATE_FILE_NAME),
      join(machineDir, 'machine.json'),
    ]) {
      expect(existsSync(kept), kept).toBe(true);
    }
  });

  it('a staged file is checked against size and sha256, lands owner-only with the source mtime, and creates dirs 0700', async () => {
    await ensureMachineDir(mirrorDir, id);
    const staging = await ensureStaging(machineDir);

    const short = await StagedFile.create(staging);
    await short.write(Buffer.from('abc'));
    await expect(short.finish({ size: 4, sha256: sha256('abc'), mtimeMs: 0 })).rejects.toBeInstanceOf(
      MirrorHashMismatchError,
    );
    await short.discard();
    const wrong = await StagedFile.create(staging);
    await wrong.write(Buffer.from('abc'));
    await expect(wrong.finish({ size: 3, sha256: sha256('abd'), mtimeMs: 0 })).rejects.toBeInstanceOf(
      MirrorHashMismatchError,
    );
    await wrong.discard();
    expect(readdirSync(staging)).toEqual([]);

    const ok = await StagedFile.create(staging);
    await ok.write(Buffer.from('ab'));
    await ok.write(Buffer.from('c'));
    const mtimeMs = 1_765_000_000_123;
    await ok.finish({ size: 3, sha256: sha256('abc'), mtimeMs });
    const dest = join(root, 'p', 'q', 'f.jsonl');
    const stat = await commitStaged(mirrorDir, ok.path, dest);
    expect(stat).toEqual({ size: 3, mtimeMs: lstatSync(dest).mtimeMs });
    expect(Math.abs(stat.mtimeMs - mtimeMs)).toBeLessThan(1);
    if (process.platform !== 'win32') {
      expect(lstatSync(dest).mode & 0o777).toBe(0o600);
      for (const dir of [join(machineDir, 'claude-code'), root, join(root, 'p'), join(root, 'p', 'q')]) {
        expect(lstatSync(dir).mode & 0o777, dir).toBe(0o700);
      }
    }

    const appended = await StagedFile.create(staging);
    await appended.copyFrom(dest, 3);
    expect(appended.digestSoFar()).toBe(sha256('abc'));
    await appended.write(Buffer.from('d'));
    await appended.finish({ size: 4, sha256: sha256('abcd'), mtimeMs });
    await appended.discard();
  });

  it('reads a missing, corrupt, or unknown-schema state as empty; a changed fingerprint drops only the ETag', async () => {
    await ensureMachineDir(mirrorDir, id);
    const statePath = join(machineDir, STATE_FILE_NAME);
    const entry: MirrorFileState = {
      agent: 'claude-code',
      root: 'projects',
      relPath: 'p/A.jsonl',
      sha256: sha256('a'),
      sourceMtimeMs: 1,
      segments: ['a'.repeat(32)],
      size: 1,
      mtimeMs: 1,
    };
    const key = mirrorKey('claude-code', 'projects', 'p/A.jsonl');
    expect(await readSyncState(machineDir, 'fp')).toEqual(emptySyncState('fp'));

    const book = new SyncStateBook(machineDir, emptySyncState('fp'));
    book.record(key, entry);
    book.commit(7, '"etag"');
    await book.flush();
    if (process.platform !== 'win32') expect(lstatSync(statePath).mode & 0o777).toBe(0o600);
    expect(await readSyncState(machineDir, 'fp')).toEqual({
      schema: 1,
      fingerprint: 'fp',
      seq: 7,
      etag: '"etag"',
      files: { [key]: entry },
    });
    expect(await readSyncState(machineDir, 'fp2')).toEqual({
      schema: 1,
      fingerprint: 'fp2',
      seq: 7,
      etag: null,
      files: { [key]: entry },
    });

    const good = readFileSync(statePath, 'utf8');
    for (const bad of [
      good.slice(0, -10),
      good.replace('"schema":1', '"schema":2'),
      good.replace('"relPath":"p/A.jsonl"', '"relPath":"../A.jsonl"'),
      good.replace(`"${key}"`, '"claude-code/projects/p/other.jsonl"'),
    ]) {
      writeFileSync(statePath, bad);
      expect(await readSyncState(machineDir, 'fp'), bad).toEqual(emptySyncState('fp'));
    }

    const racing = new SyncStateBook(machineDir, emptySyncState('fp'));
    const first = racing.flush();
    racing.commit(3, '"e"');
    await Promise.all([first, racing.flush()]);
    expect(await readSyncState(machineDir, 'fp')).toMatchObject({ seq: 3, etag: '"e"' });
  });

  it('the state book writes on its own once per batch interval, and a later good write clears a failed one', async () => {
    await ensureMachineDir(mirrorDir, id);
    const statePath = join(machineDir, STATE_FILE_NAME);
    let now = 0;
    const book = new SyncStateBook(machineDir, emptySyncState('fp'), 5_000, () => now);
    const entry = (n: number): MirrorFileState => ({
      agent: 'claude-code',
      root: 'projects',
      relPath: `f${n}`,
      sha256: sha256(String(n)),
      sourceMtimeMs: 0,
      segments: [],
      size: 0,
      mtimeMs: 0,
    });
    const key = (n: number) => mirrorKey('claude-code', 'projects', `f${n}`);
    const written = () => Object.keys(JSON.parse(readFileSync(statePath, 'utf8')).files).length;

    book.record(key(1), entry(1));
    now = 4_999;
    book.record(key(2), entry(2));
    now = 5_000;
    book.record(key(3), entry(3));
    // Recorded while the batch write is in flight: written by the flush, not lost.
    book.record(key(4), entry(4));
    await vi.waitFor(() => expect(existsSync(statePath)).toBe(true));
    await book.flush();
    expect(written()).toBe(4);

    // Windows ignores a directory's write bit, so the failing write can't be staged there.
    if (process.platform !== 'win32') {
      chmodSync(machineDir, 0o500);
      book.record(key(5), entry(5));
      await expect(book.flush()).rejects.toThrow();
      chmodSync(machineDir, 0o700);
      await expect(book.flush()).rejects.toThrow();
      book.record(key(6), entry(6));
      await book.flush();
      expect(written()).toBe(6);
    }
  });

  it('machine.json is written only when it changes, and a long name stays readable', async () => {
    await ensureMachineDir(mirrorDir, id);
    expect(await writeMachineFile(machineDir, { id, name: 'laptop' })).toBe(true);
    expect(await writeMachineFile(machineDir, { id, name: 'laptop' })).toBe(false);
    if (process.platform !== 'win32') expect(lstatSync(join(machineDir, 'machine.json')).mode & 0o777).toBe(0o600);
    expect(await writeMachineFile(machineDir, { id, name: '\u0001'.repeat(5000) })).toBe(true);
    expect(readMirrorMachine(machineDir, id)).toEqual({ id, name: id });
    expect(await writeMachineFile(machineDir, { id, name: 'desk' })).toBe(true);
    expect(readMirrorMachine(machineDir, id)).toEqual({ id, name: 'desk' });
  });

  it('a home is kept only when it is an absolute path without control characters, and never costs the machine', async () => {
    await ensureMachineDir(mirrorDir, id);
    const homeOf = (home: unknown) => {
      writeFileSync(join(machineDir, 'machine.json'), JSON.stringify({ id, name: 'n', home }));
      const m = readMirrorMachine(machineDir, id);
      expect(m).toMatchObject({ id, name: 'n' });
      return m!.home;
    };
    expect(homeOf('/home/alice')).toBe('/home/alice');
    expect(homeOf('C:\\Users\\alice')).toBe('C:\\Users\\alice');
    expect(homeOf('C:/Users/alice')).toBe('C:/Users/alice');
    for (const bad of ['home/alice', '~/x', 'C:', 'C:Users', '', '/home/a\nlice', '/home/a\u0000', 42, null]) {
      expect(homeOf(bad)).toBeUndefined();
    }
    expect(homeOf(`/${'a'.repeat(1023)}`)).toHaveLength(1024);
    expect(homeOf(`/${'a'.repeat(1024)}`)).toBeUndefined();
    // The longest home the reader keeps, fully escaped, still fits the reader's size cap.
    const longest = `/${'\ud800'.repeat(1023)}`;
    expect(await writeMachineFile(machineDir, { id, name: '\u0001'.repeat(64), home: longest })).toBe(true);
    expect(readMirrorMachine(machineDir, id)?.home).toBe(longest);
  });
});
