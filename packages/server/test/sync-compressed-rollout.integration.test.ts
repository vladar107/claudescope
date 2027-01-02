import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GARBAGE, compressRollout, overwrite, packedPath, restoreRollout, rolloutsIn, zst, type ZstdOptions } from './compressed-rollout-fixture.js';
import { bumpMtime, jsonl } from './helpers.js';
import { rows, writeAgentSession } from './mirror-fixture.js';
import { fileEntry, reassemble, segmentBytes } from './sync-bucket-reader.js';
import { hex, relTo, segmentPuts, uploadHarness, writes, type Bucket } from './sync-upload-fixture.js';
import { chmodStopsReads, lock, unlock } from './unreadable-fixture.js';

const { box, keys, machineId, newBucket } = await uploadHarness({
  prefix: 'claudescope-upload-compressed-',
  passphrase: 'compressed passphrase',
});

const { reindex } = await import('../src/data/indexing/index.js');
const { localMachine, resetLocalMachineForTests } = await import('../src/machine.js');
const { MACHINE_IDENTITY_PATH, MIRROR_DIR } = await import('../src/config.js');
const { pullAll } = await import('../src/sync/download.js');

const root = box.localRoots.codex;

interface Session {
  id: string;
  cwd: string;
  path: string;
  relPath: string;
  content: Buffer;
}
function newSession(): Session {
  const id = randomUUID();
  const cwd = `/tmp/compressed-${hex()}`;
  const path = writeAgentSession('codex', root, { sessionId: id, cwd, prompt: `prompt ${hex(200)}` });
  bumpMtime(path);
  return { id, cwd, path, relPath: relTo(root, path), content: readFileSync(path) };
}
const TURN = jsonl([
  { type: 'response_item', timestamp: '2026-06-01T10:05:00.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go on' }] } },
]);
const uploaded = (bucket: Bucket, s: Session): Buffer =>
  reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), s.relPath, 'codex'));
const entriesOf = (bucket: Bucket): string[] => bucket.manifest().files.map((f) => f.relPath);

afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});

const HEADERS: [string, ZstdOptions][] = [['with', {}], ['without', { sized: false }]];

describe.each(HEADERS)('a rollout that Codex compressed, %s the size of its content', (_, opts) => {
  it.each([['the same', false], ['another', true]])('is not uploaded again with %s time', async (__, bumped) => {
    const s = newSession();
    await reindex();
    const bucket = await newBucket();
    await bucket.push([s.cwd]);
    const before = fileEntry(bucket.manifest(), s.relPath);

    compressRollout(s.path, opts);
    if (bumped) bumpMtime(packedPath(s.path));
    for (const step of ['before the next pass', 'after it', 'restored']) {
      if (step === 'after it') await reindex();
      if (step === 'restored') restoreRollout(s.path);
      bucket.mark();
      expect([step, await bucket.push([s.cwd])]).toMatchObject([step, { segmentsUploaded: 0, skipped: [] }]);
      // Only a new time is worth a new manifest, and only once.
      if (!bumped || step !== 'before the next pass') expect([step, writes(bucket.since())]).toEqual([step, []]);
      expect(segmentPuts(bucket.since())).toEqual([]);
      expect(entriesOf(bucket)).toEqual([s.relPath]);
      expect(fileEntry(bucket.manifest(), s.relPath).segments).toEqual(before.segments);
    }
    expect(uploaded(bucket, s)).toEqual(s.content);
  });

  it('is uploaded as the plain file, and only the new turns follow once the session goes on', async () => {
    const s = newSession();
    compressRollout(s.path, opts);
    await reindex();
    const bucket = await newBucket();

    expect(await bucket.push([s.cwd])).toMatchObject({ status: 'pushed', filesUploaded: 1, skipped: [] });
    expect(entriesOf(bucket)).toEqual([s.relPath]);
    expect(s.relPath).toMatch(/\.jsonl$/);
    expect(uploaded(bucket, s)).toEqual(s.content);
    bucket.mark();
    expect(await bucket.push([s.cwd])).toMatchObject({ status: 'unchanged', skipped: [] });
    expect(writes(bucket.since())).toEqual([]);

    const first = fileEntry(bucket.manifest(), s.relPath).segments;
    restoreRollout(s.path);
    appendFileSync(s.path, TURN);
    bumpMtime(s.path);
    expect(await bucket.push([s.cwd])).toMatchObject({ status: 'pushed', segmentsUploaded: 1, skipped: [] });
    const entry = fileEntry(bucket.manifest(), s.relPath);
    expect(entry.segments.slice(0, -1)).toEqual(first);
    expect(segmentBytes(bucket.fake, keys, machineId, entry, 1).toString()).toBe(TURN);
    expect(uploaded(bucket, s)).toEqual(readFileSync(s.path));
  });

  it('gives the other machine the turns that were added before it was compressed', async () => {
    const s = newSession();
    await reindex();
    const bucket = await newBucket();
    await bucket.push([s.cwd]);
    appendFileSync(s.path, TURN);
    bumpMtime(s.path);
    compressRollout(s.path, opts);

    expect(await bucket.push([s.cwd])).toMatchObject({ status: 'pushed', segmentsUploaded: 1, skipped: [] });
    expect(entriesOf(bucket)).toEqual([s.relPath]);
    expect(segmentBytes(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), s.relPath), 1).toString()).toBe(TURN);
    expect(uploaded(bucket, s).toString()).toBe(s.content.toString() + TURN);
  });
});

describe('a damaged rollout that Codex compressed', () => {
  const cut = (whole: Buffer): Buffer => whole.subarray(0, -1);
  // All damage is found in one place. What differs is the size that the file tells: as if it were whole, or its own.
  const DAMAGES: [string, ZstdOptions, (whole: Buffer) => Buffer][] = [
    ['cut, with the size of its content', {}, cut],
    ['garbage', {}, () => GARBAGE],
    ['cut, without the size of its content', { sized: false }, cut],
  ];

  it.each(DAMAGES)('is skipped while it is %s, and the rest is uploaded', async (_, opts, damage) => {
    const [s, never, other] = [newSession(), newSession(), newSession()];
    const projects = [s.cwd, never.cwd, other.cwd];
    await reindex();
    const bucket = await newBucket();
    await bucket.push([s.cwd]);
    const before = fileEntry(bucket.manifest(), s.relPath);
    const whole = [s, never].map(({ path }) => {
      appendFileSync(path, TURN);
      bumpMtime(path);
      compressRollout(path, opts);
      const bytes = readFileSync(packedPath(path));
      overwrite(packedPath(path), damage(bytes));
      return { path, bytes };
    });

    const res = await bucket.push(projects);
    expect(res).toMatchObject({ status: 'pushed', filesUploaded: 1 });
    expect(res.skipped.map((f) => [f.relPath, f.reason]).sort()).toEqual([[never.relPath, 'unreadable'], [s.relPath, 'unreadable']].sort());
    expect(entriesOf(bucket).sort()).toEqual([other.relPath, s.relPath].sort());
    expect(fileEntry(bucket.manifest(), s.relPath)).toEqual(before);
    expect(uploaded(bucket, s)).toEqual(s.content);
    expect(uploaded(bucket, other)).toEqual(other.content);

    for (const { path, bytes } of whole) overwrite(packedPath(path), bytes);
    expect(await bucket.push(projects)).toMatchObject({ status: 'pushed', filesUploaded: 2, skipped: [] });
    for (const f of [s, never]) expect(uploaded(bucket, f).toString()).toBe(f.content.toString() + TURN);
  });
});

it.skipIf(!chmodStopsReads)('skips a compressed rollout that cannot be read and keeps its upload', async () => {
  const s = newSession();
  await reindex();
  const bucket = await newBucket();
  await bucket.push([s.cwd]);
  compressRollout(s.path);
  lock(packedPath(s.path));
  expect((await bucket.push([s.cwd])).skipped).toEqual([{ relPath: s.relPath, agent: 'codex', reason: 'unreadable' }]);
  expect(uploaded(bucket, s)).toEqual(s.content);
  unlock();
  bucket.mark();
  expect(await bucket.push([s.cwd])).toMatchObject({ status: 'unchanged', skipped: [] });
  expect(writes(bucket.since())).toEqual([]);
});

// Windows lets only administrators create links.
it.skipIf(process.platform === 'win32')('uploads nothing that a compressed rollout links to outside the sessions folder', async () => {
  const s = newSession();
  await reindex();
  const outside = join(box.work, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'file.zst'), zst('not a session of Codex\n'));
  rmSync(s.path);
  symlinkSync(join(outside, 'file.zst'), packedPath(s.path));
  const bucket = await newBucket();
  const res = await bucket.push([s.cwd]);
  rmSync(packedPath(s.path));
  expect(res.skipped).toEqual([{ relPath: s.relPath, agent: 'codex', reason: 'outside-root' }]);
  expect(segmentPuts(bucket.fake.requests)).toEqual([]);
});

// Changes which machine this is, so it has to be the last one.
it('another machine gets the plain files and one session for each', async () => {
  rmSync(root, { recursive: true });
  const [first, second] = [newSession(), newSession()];
  await reindex();
  const bucket = await newBucket();
  await bucket.push([first.cwd]);
  compressRollout(first.path);
  compressRollout(second.path, { sized: false });
  await reindex();
  await bucket.push([first.cwd, second.cwd]);
  const sessions = (): Promise<unknown[]> =>
    rows('SELECT id, cwd, message_count::INT AS messages, input_tokens::INT AS input, output_tokens::INT AS output, total_cost_usd FROM sessions ORDER BY id');
  const here = await sessions();
  expect(here).toHaveLength(2);

  rmSync(MACHINE_IDENTITY_PATH);
  resetLocalMachineForTests();
  process.env.CODEX_SESSIONS_DIR = join(box.work, 'second-machine');
  expect(await pullAll({ client: bucket.client, keys, localMachineId: localMachine().id })).toMatchObject({ status: 'done' });
  const mirror = join(MIRROR_DIR, machineId, 'codex', 'sessions');
  expect(rolloutsIn(mirror).map((p) => relTo(mirror, p))).toEqual([first.relPath, second.relPath].sort());
  for (const s of [first, second]) expect(readFileSync(join(mirror, ...s.relPath.split('/')))).toEqual(s.content);

  await reindex();
  expect(await sessions()).toEqual(here);
  expect(await rows('SELECT DISTINCT machine_id FROM sessions')).toEqual([{ machine_id: machineId }]);
});
