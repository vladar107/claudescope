import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { archiveRollout, archivedPath, storedAt, unarchiveRollout } from './archived-rollout-fixture.js';
import { compressRollout } from './compressed-rollout-fixture.js';
import { bumpMtime, jsonl } from './helpers.js';
import { writeAgentSession } from './mirror-fixture.js';
import { fileEntry, reassemble } from './sync-bucket-reader.js';
import { holds, newServer, openMachine, uploadedPaths, uploadedText } from './sync-storages-fixture.js';
import { hex, relTo, segmentPuts, uploadHarness, writes, type Bucket } from './sync-upload-fixture.js';

const { box, keys, machineId, newBucket } = await uploadHarness({
  prefix: 'claudescope-upload-archived-',
  passphrase: 'archived passphrase',
});
const { reindex } = await import('../src/data/indexing/index.js');

const root = box.localRoots.codex;

interface Session {
  cwd: string;
  path: string;
  relPath: string;
  content: Buffer;
}
function newSession(): Session {
  const cwd = `/tmp/archived-${hex()}`;
  const path = writeAgentSession('codex', root, { sessionId: randomUUID(), cwd, prompt: `prompt ${hex(200)}` });
  bumpMtime(path);
  return { cwd, path, relPath: relTo(root, path), content: readFileSync(path) };
}
const entriesOf = (bucket: Bucket): string[] => bucket.manifest().files.map((f) => f.relPath);
const uploaded = (bucket: Bucket, s: Session): Buffer =>
  reassemble(bucket.fake, keys, machineId, fileEntry(bucket.manifest(), s.relPath, 'codex'));

describe.each([['plain', false], ['compressed', true]])('a %s archived rollout', (_, compressed) => {
  it('is not uploaded again when it was uploaded before', async () => {
    const s = newSession();
    if (compressed) compressRollout(s.path);
    await reindex();
    const bucket = await newBucket();
    await bucket.push([s.cwd]);
    const { segments } = fileEntry(bucket.manifest(), s.relPath);

    archiveRollout(s.path);
    for (const step of ['before the next pass', 'after it', 'brought back']) {
      if (step === 'brought back') unarchiveRollout(s.path);
      if (step !== 'before the next pass') await reindex();
      bucket.mark();
      expect([step, await bucket.push([s.cwd])]).toMatchObject([step, { segmentsUploaded: 0, skipped: [] }]);
      // Only the new time is worth a new manifest.
      if (step !== 'brought back') expect([step, writes(bucket.since())]).toEqual([step, []]);
      expect([step, segmentPuts(bucket.since())]).toEqual([step, []]);
      expect([step, entriesOf(bucket)]).toEqual([step, [s.relPath]]);
      expect([step, fileEntry(bucket.manifest(), s.relPath).segments]).toEqual([step, segments]);
    }
    expect(uploaded(bucket, s)).toEqual(s.content);
  });

  it('is uploaded under its path in sessions/ when it never was', async () => {
    const s = newSession();
    if (compressed) compressRollout(s.path);
    archiveRollout(s.path);
    await reindex();
    const bucket = await newBucket();
    expect(await bucket.push([s.cwd])).toMatchObject({ status: 'pushed', filesUploaded: 1, skipped: [] });
    expect(s.relPath).toMatch(/^2026\/06\/01\/rollout-.*\.jsonl$/);
    expect(entriesOf(bucket)).toEqual([s.relPath]);
    expect(uploaded(bucket, s)).toEqual(s.content);
  });
});

// Windows lets only administrators create links.
it.skipIf(process.platform === 'win32')('uploads nothing that the archive links to outside of it', async () => {
  const s = newSession();
  archiveRollout(s.path);
  await reindex();
  const outside = join(box.work, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'file.jsonl'), 'not a session of Codex\n');
  rmSync(archivedPath(s.path));
  symlinkSync(join(outside, 'file.jsonl'), archivedPath(s.path));
  const bucket = await newBucket();
  expect((await bucket.push([s.cwd])).skipped).toEqual([{ relPath: s.relPath, agent: 'codex', reason: 'outside-root' }]);
  await reindex();
  await bucket.push([s.cwd]);
  expect(segmentPuts(bucket.fake.requests)).toEqual([]);
});

// Opens a machine of its own, so these have to be the last ones.
describe('a project that moves to another storage', () => {
  const TURN = jsonl([
    { type: 'response_item', timestamp: '2026-06-01T10:05:00.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go on' }] } },
  ]);

  it.each([['in sessions/', false], ['in the archive', true]])('takes the rollout %s as it is now, not the older upload with a newer time', async (_, archived) => {
    const [from, to] = [await newServer('from'), await newServer('to')];
    const work = await openMachine('archived-move');
    const [fromId, toId] = [work.addStorage(from), work.addStorage(to)];
    const cwd = `/tmp/archived-move-${hex()}`;
    const s = work.write('codex', cwd);
    await work.reindex();
    work.assign(cwd, fromId);
    await work.push();
    expect(holds(from, work.id, s)).toBe(true);

    const older = statSync(s.path).mtimeMs / 1000 - 3600;
    appendFileSync(s.path, TURN);
    utimesSync(s.path, older, older);
    if (archived) archiveRollout(s.path);
    await work.reindex();
    work.assign(cwd, toId);
    for (const step of ['moved', 'the next push']) {
      await work.push();
      expect([step, uploadedText(to, work.id, 'codex', s.relPath)]).toEqual([step, readFileSync(storedAt(s.path), 'utf8')]);
      expect([step, holds(to, work.id, s), uploadedPaths(from, work.id)]).toEqual([step, true, []]);
    }
  });
});
