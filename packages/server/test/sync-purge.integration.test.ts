/**
 * Purging this machine's uploads against the in-process fake S3 server, with
 * pushes from a real index built from synthetic fixtures in a sandbox (the
 * setup lives in `sync-upload-fixture.ts`).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { uploadHarness, type Bucket } from './sync-upload-fixture.js';

const { box, keys, machineId, newBucket, newClaudeProject } = await uploadHarness({
  prefix: 'claudescope-purge-',
  passphrase: 'test passphrase',
});

const { reindex } = await import('../src/data/index.js');
const { pullAll } = await import('../src/sync/download.js');
const { loadUploadState } = await import('../src/sync/upload-state.js');
const { BUCKET_JSON_KEY, machinePrefix, manifestKey } = await import('../src/sync/format.js');
const { ManifestMissingError, PurgeIncompleteError, PushCancelledError, purgeUploads } = await import(
  '../src/sync/upload.js'
);

const OTHER_MACHINE = '00000000-0000-4000-8000-000000000001';
const otherKeys = [BUCKET_JSON_KEY, manifestKey(OTHER_MACHINE), `${machinePrefix(OTHER_MACHINE)}seg/${'a'.repeat(32)}`];

const purge = (b: Bucket) =>
  purgeUploads({ client: b.client, keys, target: { endpoint: b.fake.endpoint, bucket: b.fake.bucket } });

const ownKeys = (b: Bucket): string[] =>
  [...b.fake.objects.keys()].filter((k) => k.startsWith(machinePrefix(machineId)));

/** A bucket holding this machine's push of two projects, plus objects that are not this machine's. */
async function pushedBucket(label: string): Promise<{ bucket: Bucket; cwds: string[] }> {
  const cwds = [newClaudeProject(`${label}-a`).cwd, newClaudeProject(`${label}-b`).cwd];
  await reindex();
  const bucket = await newBucket();
  await bucket.push(cwds);
  for (const k of otherKeys) bucket.fake.objects.set(k, { body: Buffer.from('x'), etag: '"x"' });
  return { bucket, cwds };
}

describe('purge', () => {
  it("deletes this machine's objects and push state, and nothing of another machine", async () => {
    const { bucket } = await pushedBucket('all');
    const before = ownKeys(bucket);
    expect(before.length).toBeGreaterThanOrEqual(3);

    const res = await purge(bucket);

    expect(res.objectsDeleted).toBe(before.length);
    expect(ownKeys(bucket)).toEqual([]);
    for (const k of otherKeys) expect(bucket.fake.objects.has(k)).toBe(true);
    expect(loadUploadState(bucket.statePath)).toEqual({ gc: {}, sharedCache: {}, seqFloor: 1 });
  });

  it('continues above the purged seq, so readers accept the next push and drop the purged files', async () => {
    const a = newClaudeProject('reader-a');
    const b = newClaudeProject('reader-b');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([a.cwd]);
    await bucket.push([a.cwd, b.cwd]);
    const mirrorDir = join(box.work, 'purge-reader-mirror');
    const pull = () =>
      pullAll({ client: bucket.client, keys, localMachineId: '00000000-0000-4000-8000-0000000000aa', mirrorDir });
    const mirrorText = (): string =>
      readdirSync(join(mirrorDir, machineId), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))
        .join('\n');
    await pull();
    expect(mirrorText()).toContain(a.prompt);

    rmSync(bucket.statePath);
    await purge(bucket);
    await expect(bucket.push([b.cwd])).resolves.toMatchObject({ status: 'pushed', seq: 3 });
    const pulled = await pull();

    expect(pulled.status === 'done' && pulled.machines.find((m) => m.machineId === machineId)).toMatchObject({
      status: 'updated',
    });
    expect(mirrorText()).not.toContain(a.prompt);
    expect(mirrorText()).toContain(b.prompt);
  });

  it('deletes no segment while the manifest still references it', async () => {
    const { bucket } = await pushedBucket('manifest-first');
    const segments = ownKeys(bucket).filter((k) => k.includes('/seg/'));
    bucket.fake.failNext(
      { status: 500, code: 'InternalError' },
      (r) => r.method === 'DELETE' && r.key === manifestKey(machineId),
    );

    await expect(purge(bucket)).rejects.toThrow(/InternalError/);

    expect(bucket.fake.objects.has(manifestKey(machineId))).toBe(true);
    for (const k of segments) expect(bucket.fake.objects.has(k)).toBe(true);
  });

  it('keeps the push state when cut short, so pushes refuse until a purge completes', async () => {
    const { bucket, cwds } = await pushedBucket('partial');
    bucket.fake.failNext(
      { status: 500, code: 'InternalError' },
      (r) => r.method === 'DELETE' && !!r.key?.includes('/seg/'),
    );

    await expect(purge(bucket)).rejects.toThrow(/InternalError/);
    expect(bucket.fake.objects.has(manifestKey(machineId))).toBe(false);
    expect(ownKeys(bucket).length).toBeGreaterThan(0);
    expect(loadUploadState(bucket.statePath).manifest).toBeDefined();
    await expect(bucket.push(cwds)).rejects.toBeInstanceOf(ManifestMissingError);

    await purge(bucket);
    expect(ownKeys(bucket)).toEqual([]);
    await expect(bucket.push(cwds.slice(0, 1))).resolves.toMatchObject({ status: 'pushed', seq: 2 });
    expect(bucket.manifest().files).toHaveLength(1);
  });

  it('fails without dropping the push state while objects keep reappearing', async () => {
    const { bucket } = await pushedBucket('racing');
    const ghost = `${machinePrefix(machineId)}seg/${'b'.repeat(32)}`;
    bucket.fake.onRequest = (r) => {
      if (r.query['list-type'] === '2') bucket.fake.objects.set(ghost, { body: Buffer.from('g'), etag: '"g"' });
    };

    await expect(purge(bucket)).rejects.toBeInstanceOf(PurgeIncompleteError);
    expect(loadUploadState(bucket.statePath).manifest).toBeDefined();
  });

  it('runs after the running push, cancels the waiting one, and queues a later push behind itself', async () => {
    const a = newClaudeProject('queue-a').cwd;
    const b = newClaudeProject('queue-b').cwd;
    await reindex();
    const bucket = await newBucket();

    const running = bucket.push([a]);
    const waiting = bucket.push([a, b]);
    const purged = purge(bucket);
    const after = bucket.push([b]);

    await expect(running).resolves.toMatchObject({ status: 'pushed', seq: 1 });
    await expect(waiting).rejects.toBeInstanceOf(PushCancelledError);
    expect((await purged).objectsDeleted).toBeGreaterThanOrEqual(2);
    await expect(after).resolves.toMatchObject({ status: 'pushed', seq: 2 });
    expect(bucket.manifest().projects).toEqual([{ cwd: b }]);
  });
});
