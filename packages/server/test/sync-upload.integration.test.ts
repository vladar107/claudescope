/**
 * Sync push against the in-process fake S3 server and a real index built from
 * synthetic fixtures in a sandbox (never a real agent source or state dir).
 *
 * Each test gets its own bucket (`newBucket`), so its push state file — keyed
 * by endpoint and bucket — starts empty, and its own project
 * (`newClaudeProject`), so tests never see each other's sessions. Push with
 * `bucket.push([cwd, ...])`; read what landed with the helpers in
 * `sync-bucket-reader.ts`. The setup lives in `sync-upload-fixture.ts`.
 */

import { describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeRequest } from './fake-s3.js';
import { jsonl } from './helpers.js';
import { writeAgentSession, type SyncedAgent } from './mirror-fixture.js';
import { bucketText, fileEntry, reassemble } from './sync-bucket-reader.js';
import {
  extraTurn,
  isManifestPut,
  isSegmentPut,
  segmentPuts,
  uploadHarness,
  writes,
  type Bucket,
} from './sync-upload-fixture.js';

const { box, keys, machineId, newBucket, newClaudeProject, nextProjectNumber } = await uploadHarness({
  prefix: 'claudescope-upload-',
  passphrase: 'test passphrase',
});

const { reindex } = await import('../src/data/index.js');
const { localMachine } = await import('../src/machine.js');
const { S3Error } = await import('../src/sync/s3.js');
const { open, seal } = await import('../src/sync/envelope.js');
const { manifestAad, manifestKey, segmentAad, segmentKey } = await import('../src/sync/format.js');
const {
  ClonedStateDirError,
  ManifestMissingError,
  ManifestTooLargeError,
  ManifestUnreadableError,
  PreviousSharedFileError,
} = await import('../src/sync/upload.js');
type S3ClientT = import('../src/sync/s3.js').S3Client;

describe('push', () => {
  it('uploads the opted project and nothing of another', async () => {
    const opted = newClaudeProject('opted');
    const other = newClaudeProject('other');
    await reindex();
    const bucket = await newBucket();

    const res = await bucket.push([opted.cwd]);

    expect(res).toMatchObject({ status: 'pushed', seq: 1, filesUploaded: 1, segmentsUploaded: 1, skipped: [] });
    const m = bucket.manifest();
    expect(m.machine).toMatchObject({ id: machineId, installNonce: localMachine().installNonce });
    expect(m.projects).toEqual([{ cwd: opted.cwd }]);
    expect(m.files.map((f) => [f.agent, f.root, f.relPath])).toEqual([['claude-code', 'projects', opted.relPath]]);
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(m, opted.relPath))).toEqual(readFileSync(opted.path));

    const text = bucketText(bucket.fake, keys);
    expect(text).toContain(opted.prompt);
    for (const needle of [other.sessionId, other.cwd, other.prompt]) expect(text).not.toContain(needle);
  });

  it('uploads only the appended tail, as the next segment index', async () => {
    const p = newClaudeProject('append');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const before = fileEntry(bucket.manifest(), p.relPath);
    const tail = extraTurn(p, 2);
    appendFileSync(p.path, tail);
    bucket.mark();

    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'pushed', seq: 2, filesUploaded: 1, segmentsUploaded: 1 });
    const puts = segmentPuts(bucket.since());
    expect(puts).toHaveLength(1);
    const after = fileEntry(bucket.manifest(), p.relPath);
    expect(after.segments).toHaveLength(2);
    expect(after.segments[0]).toEqual(before.segments[0]);
    const newId = after.segments[1]!.id;
    expect(puts[0]!.key).toBe(segmentKey(machineId, newId));
    const sealed = bucket.fake.objects.get(segmentKey(machineId, newId))!.body;
    expect(open(keys.encKey, sealed, segmentAad(machineId, newId, 1)).toString('utf8')).toBe(tail);
    expect(reassemble(bucket.fake, keys, machineId, after)).toEqual(readFileSync(p.path));
  });

  it('rewrites a truncated file as fresh segments from index 0', async () => {
    const p = newClaudeProject('truncate');
    appendFileSync(p.path, extraTurn(p, 2));
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const before = fileEntry(bucket.manifest(), p.relPath);
    const lines = readFileSync(p.path, 'utf8').split('\n').filter(Boolean);
    writeFileSync(p.path, `${lines[0]}\n`);

    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'pushed', seq: 2, segmentsUploaded: 1 });
    const after = fileEntry(bucket.manifest(), p.relPath);
    expect(after.size).toBe(readFileSync(p.path).length);
    expect(after.segments).toHaveLength(1);
    expect(before.segments.map((s) => s.id)).not.toContain(after.segments[0]!.id);
    expect(reassemble(bucket.fake, keys, machineId, after)).toEqual(readFileSync(p.path));
  });

  it.each([
    ['the manifest PUT fails after an append', 'append', 'manifest'],
    ['the manifest PUT fails after a rewrite', 'rewrite', 'manifest'],
    ['a segment PUT fails', 'rewrite', 'segment'],
  ] as const)('keeps the previous manifest and its segments readable when %s', async (_, change, failing) => {
    const p = newClaudeProject(`killed-${change}-${failing}`);
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const original = readFileSync(p.path);
    if (change === 'append') appendFileSync(p.path, extraTurn(p, 2));
    else writeFileSync(p.path, extraTurn(p, 3));
    // A segment PUT is tried twice before the push gives up on it.
    for (let i = 0; i < (failing === 'segment' ? 2 : 1); i++) {
      bucket.fake.failNext(
        { status: 500, code: 'InternalError' },
        (r) => (failing === 'manifest' ? isManifestPut(r) : isSegmentPut(r)),
      );
    }

    await expect(bucket.push([p.cwd])).rejects.toBeInstanceOf(S3Error);

    const m = bucket.manifest();
    expect(m.seq).toBe(1);
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(m, p.relPath))).toEqual(original);

    const res = await bucket.push([p.cwd]);
    expect(res).toMatchObject({ status: 'pushed', seq: 2 });
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), p.relPath))).toEqual(
      readFileSync(p.path),
    );
  });

  it('writes nothing when there is no change', async () => {
    const p = newClaudeProject('steady');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    bucket.mark();

    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'unchanged', seq: 1, filesUploaded: 0, segmentsUploaded: 0, bytesUploaded: 0 });
    expect(writes(bucket.since())).toEqual([]);
  });

  it('runs a push made while another is running after it, with its own projects', async () => {
    const a = newClaudeProject('queued-a');
    const b = newClaudeProject('queued-b');
    await reindex();
    const bucket = await newBucket();

    const [first, second] = await Promise.all([bucket.push([a.cwd]), bucket.push([a.cwd, b.cwd])]);

    expect(first).toMatchObject({ status: 'pushed', seq: 1 });
    expect(second).toMatchObject({ status: 'pushed', seq: 2 });
    expect(bucket.manifest().files.map((f) => f.relPath).sort()).toEqual([a.relPath, b.relPath].sort());
  });

  it('writes no manifest when every change was skipped', async () => {
    const p = newClaudeProject('all-skipped');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const original = readFileSync(p.path);
    appendFileSync(p.path, extraTurn(p, 2));
    // The file shrinks back while its tail is being uploaded.
    bucket.fake.onRequest = (r) => {
      if (isSegmentPut(r)) writeFileSync(p.path, original);
    };
    bucket.mark();

    const res = await bucket.push([p.cwd]);

    bucket.fake.onRequest = undefined;
    expect(res).toMatchObject({ status: 'unchanged', seq: 1 });
    expect(res.skipped).toEqual([{ relPath: p.relPath, agent: 'claude-code', reason: 'changed-while-reading' }]);
    expect(bucket.since().filter(isManifestPut)).toEqual([]);
    expect(bucket.manifest().seq).toBe(1);
  });

  it('skips a transcript that also holds a session of another project, keeping its uploaded copy', async () => {
    const opted = newClaudeProject('mixed-opted');
    const other = newClaudeProject('mixed-other');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([opted.cwd]);
    const uploaded = readFileSync(opted.path);
    // A resumed session of another project continues in the opted session's file.
    appendFileSync(
      opted.path,
      jsonl([
        {
          type: 'user',
          sessionId: other.sessionId,
          cwd: other.cwd,
          isSidechain: false,
          uuid: `${other.sessionId}-mixed`,
          parentUuid: null,
          timestamp: '2026-06-01T10:05:00.000Z',
          message: { role: 'user', content: `mixed-${other.prompt}` },
        },
      ]),
    );
    await reindex();

    const res = await bucket.push([opted.cwd]);

    expect(res.skipped).toContainEqual({ relPath: opted.relPath, agent: 'claude-code', reason: 'mixed-projects' });
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), opted.relPath))).toEqual(uploaded);
    expect(bucketText(bucket.fake, keys)).not.toContain(`mixed-${other.prompt}`);
  });

  // DuckDB on Windows fails fatally on a pre-1970 file mtime and invalidates the
  // shared index, so the next test's reindex must not meet a backdated transcript.
  const undatePreEpoch = (path: string): void => {
    const now = new Date();
    utimesSync(path, now, now);
  };

  it('uploads a transcript dated before 1970 with mtime 0', async (ctx) => {
    const p = newClaudeProject('pre-epoch');
    await reindex();
    const past = new Date(-86_400_000);
    try {
      utimesSync(p.path, past, past);
    } catch {
      ctx.skip();
    }
    ctx.onTestFinished(() => undatePreEpoch(p.path));
    // Node on Windows reports a pre-1970 mtime wrapped past 2038, never negative.
    if (process.platform !== 'win32' && statSync(p.path).mtimeMs >= 0) ctx.skip();
    const bucket = await newBucket();

    expect(await bucket.push([p.cwd])).toMatchObject({ status: 'pushed', seq: 1 });
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(entry.mtimeMs).toBe(0);
    expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(p.path));
    expect(await bucket.push([p.cwd])).toMatchObject({ status: 'unchanged' });
  });

  it('re-reads a file dated before 1970 whose content changed at the same size', async (ctx) => {
    const p = newClaudeProject('pre-epoch-edit');
    await reindex();
    const past = new Date(-86_400_000);
    const backdate = (): boolean => {
      try {
        utimesSync(p.path, past, past);
      } catch {
        return false;
      }
      return process.platform === 'win32' || statSync(p.path).mtimeMs < 0;
    };
    ctx.onTestFinished(() => undatePreEpoch(p.path));
    if (!backdate()) ctx.skip();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    writeFileSync(p.path, readFileSync(p.path, 'utf8').replace('"done"', '"DONE"'));
    backdate();

    expect(await bucket.push([p.cwd])).toMatchObject({ status: 'pushed', seq: 2 });
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), p.relPath))).toEqual(
      readFileSync(p.path),
    );
  });
});

describe('push refuses before writing anything', () => {
  /** Put a sealed manifest JSON (any shape) under this machine's key, with a fresh ETag. */
  function plantManifest(bucket: Bucket, manifest: unknown, key: Uint8Array = keys.encKey): void {
    bucket.fake.objects.set(manifestKey(machineId), {
      body: seal(key, Buffer.from(JSON.stringify(manifest), 'utf8'), manifestAad(machineId)),
      etag: `"planted-${randomBytes(4).toString('hex')}"`,
    });
  }

  const validManifest = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    formatVersion: 1,
    minReaderVersion: 1,
    seq: 7,
    writtenAt: '2026-06-01T00:00:00.000Z',
    machine: { id: machineId, name: 'elsewhere', installNonce: localMachine().installNonce, home: '/home/x' },
    projects: [],
    files: [],
    ...patch,
  });

  /** Expect `push` to reject with `error` and leave the bucket exactly as it was. */
  async function expectRefusal(bucket: Bucket, projects: string[], check: (err: unknown) => void): Promise<void> {
    const snapshot = new Map([...bucket.fake.objects].map(([k, v]) => [k, v.etag]));
    bucket.mark();
    const err = await bucket.push(projects).then(
      () => undefined,
      (e: unknown) => e,
    );
    check(err);
    expect(writes(bucket.since())).toEqual([]);
    expect(new Map([...bucket.fake.objects].map(([k, v]) => [k, v.etag]))).toEqual(snapshot);
  }

  it('refuses a manifest written by another install under this machine id', async () => {
    const p = newClaudeProject('cloned');
    await reindex();
    const bucket = await newBucket();
    const twin = { id: machineId, name: 'twin', installNonce: 'another-install', home: '/' };
    plantManifest(bucket, validManifest({ machine: twin }));

    await expectRefusal(bucket, [p.cwd], (err) => expect(err).toBeInstanceOf(ClonedStateDirError));
  });

  it('refuses to push from a copy of the state dir once the original pushed', async () => {
    const p = newClaudeProject('copied-state');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    // Install B: the same machine.json and the same push state, copied.
    const copied = readFileSync(bucket.statePath);
    appendFileSync(p.path, extraTurn(p, 2));
    await bucket.push([p.cwd]);
    writeFileSync(bucket.statePath, copied);
    appendFileSync(p.path, extraTurn(p, 3));

    await expectRefusal(bucket, [p.cwd], (err) => expect(err).toBeInstanceOf(ClonedStateDirError));
  });

  it('refuses a 404 after this machine has pushed', async () => {
    const p = newClaudeProject('vanished');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    appendFileSync(p.path, extraTurn(p, 2));
    bucket.fake.objects.delete(manifestKey(machineId));

    await expectRefusal(bucket, [p.cwd], (err) => expect(err).toBeInstanceOf(ManifestMissingError));
  });

  it.each([
    ['auth', (b: Bucket) => plantManifest(b, validManifest(), randomBytes(32))],
    ['invalid', (b: Bucket) => plantManifest(b, validManifest({ files: 'nope' }))],
    ['too-new', (b: Bucket) => plantManifest(b, validManifest({ formatVersion: 9, minReaderVersion: 9 }))],
  ] as const)('refuses a manifest that does not read (%s)', async (reason, plant) => {
    const p = newClaudeProject(`unreadable-${reason}`);
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    appendFileSync(p.path, extraTurn(p, 2));
    plant(bucket);

    await expectRefusal(bucket, [p.cwd], (err) => {
      expect(err).toBeInstanceOf(ManifestUnreadableError);
      expect((err as InstanceType<typeof ManifestUnreadableError>).reason).toBe(reason);
    });
  });
});

describe('commit recovery', () => {
  it('adopts its own manifest when the state save after the commit was lost', async () => {
    const p = newClaudeProject('lost-save');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    appendFileSync(p.path, extraTurn(p, 2));
    let atCommit: Buffer | undefined;
    bucket.fake.onRequest = (r) => {
      if (isManifestPut(r)) atCommit = readFileSync(bucket.statePath);
    };
    await bucket.push([p.cwd]);
    bucket.fake.onRequest = undefined;
    // The process died after the manifest PUT, before the state recorded it.
    expect(JSON.parse(atCommit!.toString('utf8'))).toMatchObject({ pendingSeq: 2, interrupted: true });
    writeFileSync(bucket.statePath, atCommit!);
    appendFileSync(p.path, extraTurn(p, 3));

    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'pushed', seq: 3 });
    expect(reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), p.relPath))).toEqual(
      readFileSync(p.path),
    );
  });
});

describe('shared files', () => {
  const SHARED: Partial<Record<SyncedAgent, string>> = { antigravity: 'history.jsonl', junie: 'index.jsonl' };

  /** A shared-file line for `sessionId`, carrying `text` where the format keeps prompt text. */
  function sharedLine(agent: SyncedAgent, sessionId: string, cwd: string, text: string): string {
    return agent === 'junie'
      ? jsonl([
          {
            sessionId,
            createdAt: Date.parse('2026-06-01T10:00:00Z'),
            updatedAt: Date.parse('2026-06-02T10:00:00Z'),
            projectDir: cwd,
            taskName: text,
          },
        ])
      : jsonl([
          { display: text, timestamp: Date.parse('2026-06-02T10:00:00Z'), workspace: cwd, conversationId: sessionId },
        ]);
  }

  /** One session of `agent` in a fresh project, indexed and pushed opted-in. */
  async function pushedSession(agent: SyncedAgent, label: string) {
    const sessionId = randomUUID();
    const cwd = `/tmp/upload-${label}-${nextProjectNumber()}`;
    const prompt = `prompt-${label}-${randomBytes(4).toString('hex')}`;
    writeAgentSession(agent, box.localRoots[agent], { sessionId, cwd, prompt });
    await reindex();
    const bucket = await newBucket();
    await bucket.push([cwd]);
    const sharedRel = SHARED[agent]!;
    const sharedPath = join(box.localRoots[agent], sharedRel);
    const uploaded = () =>
      reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), sharedRel, agent)).toString('utf8');
    return { sessionId, cwd, prompt, bucket, sharedPath, uploaded };
  }

  it.each(['antigravity', 'junie'] as const)(
    '%s: a turned-off session keeps its uploaded lines and uploads none of its new ones',
    async (agent) => {
      const s = await pushedSession(agent, `off-${agent}`);
      const before = s.uploaded();
      expect(before).toContain(s.prompt);
      const later = `later-${randomBytes(6).toString('hex')}`;
      appendFileSync(s.sharedPath, sharedLine(agent, s.sessionId, s.cwd, later));

      await s.bucket.push([]);

      expect(bucketText(s.bucket.fake, keys)).not.toContain(later);
      expect(s.uploaded()).toBe(before);
    },
  );

  it('reads the uploaded copy back from the bucket when the local cache is gone', async () => {
    const s = await pushedSession('antigravity', 'refetch');
    const before = s.uploaded();
    const later = `later-${randomBytes(6).toString('hex')}`;
    appendFileSync(s.sharedPath, sharedLine('antigravity', s.sessionId, s.cwd, later));
    const state = JSON.parse(readFileSync(s.bucket.statePath, 'utf8')) as Record<string, unknown>;
    writeFileSync(s.bucket.statePath, JSON.stringify({ ...state, sharedCache: {} }));
    s.bucket.mark();

    await s.bucket.push([]);

    expect(s.bucket.since().some((r) => r.method === 'GET' && r.key?.includes('/seg/'))).toBe(true);
    expect(bucketText(s.bucket.fake, keys)).not.toContain(later);
    expect(s.uploaded()).toBe(before);
  });

  it('refuses to push when the uploaded copy cannot be read back', async () => {
    const s = await pushedSession('antigravity', 'refetch-fails');
    const state = JSON.parse(readFileSync(s.bucket.statePath, 'utf8')) as Record<string, unknown>;
    writeFileSync(s.bucket.statePath, JSON.stringify({ ...state, sharedCache: {} }));
    for (const seg of fileEntry(s.bucket.manifest(), 'history.jsonl', 'antigravity').segments) {
      s.bucket.fake.objects.delete(segmentKey(machineId, seg.id));
    }
    s.bucket.mark();

    await expect(s.bucket.push([])).rejects.toBeInstanceOf(PreviousSharedFileError);
    expect(writes(s.bucket.since())).toEqual([]);
  });

  it("writes nothing when only another project's line changed", async () => {
    const s = await pushedSession('antigravity', 'neighbour');
    appendFileSync(s.sharedPath, sharedLine('antigravity', randomUUID(), '/tmp/not-opted', 'not opted'));
    s.bucket.mark();

    const res = await s.bucket.push([s.cwd]);

    expect(res).toMatchObject({ status: 'unchanged', seq: 1 });
    expect(writes(s.bucket.since())).toEqual([]);
  });
});

describe('failure and cancellation', () => {
  it('commits the files that finished when another file\'s segment PUT fails, then rethrows', async () => {
    const a = newClaudeProject('partial-a');
    const b = newClaudeProject('partial-b');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([a.cwd, b.cwd]);
    const original = new Map([a, b].map((p) => [p.relPath, readFileSync(p.path)]));
    for (const p of [a, b]) appendFileSync(p.path, extraTurn(p, 2));
    // Whichever file's segment PUT arrives first lands; the other's fails both attempts.
    let landed: string | undefined;
    const theOther = (r: FakeRequest): boolean => {
      if (!isSegmentPut(r)) return false;
      landed ??= r.key;
      return r.key !== landed;
    };
    for (let i = 0; i < 2; i++) bucket.fake.failNext({ status: 500, code: 'InternalError' }, theOther);

    await expect(bucket.push([a.cwd, b.cwd])).rejects.toBeInstanceOf(S3Error);

    const m = bucket.manifest();
    expect(m.seq).toBe(2);
    const holdsLanded = (p: { relPath: string }): boolean =>
      fileEntry(m, p.relPath).segments.some((s) => segmentKey(machineId, s.id) === landed);
    const committed = [a, b].find(holdsLanded)!;
    const failed = committed === a ? b : a;
    const reassembled = (p: { relPath: string }): Buffer =>
      reassemble(bucket.fake, keys, machineId, fileEntry(m, p.relPath));
    expect(reassembled(committed)).toEqual(readFileSync(committed.path));
    expect(reassembled(failed)).toEqual(original.get(failed.relPath));
  });

  it('retries a segment PUT that fails once', async () => {
    const p = newClaudeProject('retry');
    await reindex();
    const bucket = await newBucket();
    bucket.fake.failNext({ status: 500, code: 'InternalError' }, isSegmentPut);

    expect(await bucket.push([p.cwd])).toMatchObject({ status: 'pushed', seq: 1, segmentsUploaded: 1 });
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(p.path));
  });

  it('commits nothing when aborted before the manifest PUT', async () => {
    const p = newClaudeProject('abort-before');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    appendFileSync(p.path, extraTurn(p, 2));
    const controller = new AbortController();
    bucket.fake.onRequest = (r) => {
      if (isSegmentPut(r)) controller.abort();
    };
    bucket.mark();

    const err = await bucket.push([p.cwd], { signal: controller.signal }).then(() => undefined, (e: unknown) => e);

    bucket.fake.onRequest = undefined;
    expect(err).toMatchObject({ name: 'AbortError' });
    expect(bucket.since().filter(isManifestPut)).toEqual([]);
    expect(bucket.manifest().seq).toBe(1);
  });

  it('completes a push aborted after its manifest PUT', async () => {
    const p = newClaudeProject('abort-after');
    await reindex();
    const bucket = await newBucket();
    const controller = new AbortController();
    bucket.fake.onRequest = (r) => {
      if (isManifestPut(r)) controller.abort();
    };

    const res = await bucket.push([p.cwd], { signal: controller.signal });

    bucket.fake.onRequest = undefined;
    expect(res).toMatchObject({ status: 'pushed', seq: 1 });
    expect(bucket.manifest().seq).toBe(1);
  });

  it('runs one waiting push with the latest options for every caller that queued behind a running one', async () => {
    const a = newClaudeProject('queue-a');
    const b = newClaudeProject('queue-b');
    await reindex();
    const bucket = await newBucket();

    const running = bucket.push([a.cwd]);
    const waiting = bucket.push([a.cwd]);
    const latest = bucket.push([a.cwd, b.cwd]);
    const [r1, r2, r3] = await Promise.all([running, waiting, latest]);

    expect(r1).toMatchObject({ status: 'pushed', seq: 1 });
    expect(r2).toBe(r3);
    expect(r3).toMatchObject({ status: 'pushed', seq: 2 });
    expect(bucket.manifest().files.map((f) => f.relPath).sort()).toEqual([a.relPath, b.relPath].sort());
  });
  it('queues pushes per target: a call for another bucket never replaces a waiting one', async () => {
    const a = newClaudeProject('target-a');
    const a2 = newClaudeProject('target-a2');
    const b = newClaudeProject('target-b');
    await reindex();
    const bucketA = await newBucket();
    const bucketB = await newBucket();

    const runningA = bucketA.push([a.cwd]);
    const waitingA = bucketA.push([a.cwd, a2.cwd]);
    const forB = bucketB.push([b.cwd]);
    const [r1, r2, r3] = await Promise.all([runningA, waitingA, forB]);

    expect(r1).toMatchObject({ status: 'pushed', seq: 1 });
    expect(r2).toMatchObject({ status: 'pushed', seq: 2 });
    expect(r3).toMatchObject({ status: 'pushed', seq: 1 });
    expect(bucketA.manifest().files.map((f) => f.relPath).sort()).toEqual([a.relPath, a2.relPath].sort());
    expect(bucketB.manifest().files.map((f) => f.relPath)).toEqual([b.relPath]);
  });

  it('keeps the id of a segment whose PUT landed but whose response was lost', async () => {
    const p = newClaudeProject('lost-response');
    await reindex();
    const bucket = await newBucket();
    let lost = false;
    // The first segment PUT reaches the bucket, but its response never comes back.
    const lossy = new Proxy(bucket.client, {
      get(target, prop) {
        if (prop === 'putObject') {
          return async (...args: Parameters<S3ClientT['putObject']>) => {
            const res = await target.putObject(...args);
            if (!lost && args[0].includes('/seg/')) {
              lost = true;
              throw new S3Error(0, 'NetworkError', 'connection reset');
            }
            return res;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const res = await bucket.push([p.cwd], { client: lossy });

    expect(res).toMatchObject({ status: 'pushed', segmentsUploaded: 1 });
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(p.path));
    const stored = [...bucket.fake.objects.keys()].filter((k) => k.includes('/seg/'));
    expect(stored).toEqual(entry.segments.map((s) => segmentKey(machineId, s.id)));
  });

  it('rejects with the abort reason when an abort coincides with a failed segment PUT', async () => {
    const p = newClaudeProject('abort-and-fail');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    appendFileSync(p.path, extraTurn(p, 2));
    const controller = new AbortController();
    let segmentAttempts = 0;
    bucket.fake.onRequest = (r) => {
      if (isSegmentPut(r) && ++segmentAttempts === 2) controller.abort();
    };
    for (let i = 0; i < 2; i++) bucket.fake.failNext({ status: 500, code: 'InternalError' }, isSegmentPut);

    const err = await bucket.push([p.cwd], { signal: controller.signal }).then(() => undefined, (e: unknown) => e);

    bucket.fake.onRequest = undefined;
    expect(err).toBe(controller.signal.reason);
    expect(bucket.manifest().seq).toBe(1);
  });
});

describe('manifest contents', () => {
  it('refuses a manifest over the size limit before uploading anything', async () => {
    const p = newClaudeProject('too-large');
    await reindex();
    const bucket = await newBucket();
    bucket.mark();

    await expect(bucket.push([p.cwd], { maxManifestBytes: 256 })).rejects.toBeInstanceOf(ManifestTooLargeError);
    expect(writes(bucket.since())).toEqual([]);
  });

  it('keeps a transcript deleted locally in the manifest', async () => {
    const p = newClaudeProject('deleted');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const uploaded = readFileSync(p.path);
    rmSync(p.path);
    await reindex();

    await bucket.push([p.cwd]);

    expect(reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), p.relPath))).toEqual(uploaded);
  });
});
