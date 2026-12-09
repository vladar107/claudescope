/**
 * Sync push acceptance matrix (docs/plans/0104-sync-upload.md, Testing),
 * against the in-process fake S3 server and a real index built from synthetic
 * fixtures in a sandbox. Complements sync-upload.integration.test.ts, which
 * covers the push protocol on one Claude Code project; this file covers what
 * needs every connector, the mirror, containment, large files, segment GC
 * over time, and secrets. The mirror round trip is in
 * sync-upload-roundtrip.integration.test.ts.
 *
 * Each test gets its own bucket, so its push state starts empty.
 */

import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { FakeRequest } from './fake-s3.js';
import { jsonl } from './helpers.js';
import {
  DEFAULT_ROOT,
  SYNCED_AGENTS,
  mirrorRoot,
  rows,
  writeAgentSession,
  writeMirrorMachine,
  type SyncedAgent,
} from './mirror-fixture.js';
import { bucketText, fileEntry, reassemble } from './sync-bucket-reader.js';
import {
  floorKdf,
  hex,
  isManifestPut,
  isSegmentPut,
  nextTurn,
  relTo,
  segmentPuts,
  uploadHarness,
  writeFullSession,
  writeMatrix,
  type Bucket,
  type Project,
} from './sync-upload-fixture.js';

const PASSPHRASE = `matrix passphrase ${randomBytes(12).toString('hex')}`;
const { box, keys, machineId, clock, newBucket, clientFor, newClaudeProject } = await uploadHarness({
  prefix: 'claudescope-upload-matrix-',
  passphrase: PASSPHRASE,
});

const { reindex } = await import('../src/data/index.js');
const { deriveKeys } = await import('../src/sync/envelope.js');
const { MAX_SEGMENT_BYTES, machinePrefix, manifestKey, newSegmentId, segmentKey } = await import(
  '../src/sync/format.js'
);
const { GC_GRACE_MS, needsCompaction } = await import('../src/sync/upload-plan.js');
type Manifest = import('../src/sync/format.js').Manifest;
type PushResult = import('../src/sync/upload.js').PushResult;

const T0 = clock.now;

const matrix = writeMatrix(box);

beforeAll(async () => {
  await reindex();
});

const deletedKeys = (reqs: FakeRequest[]): string[] => reqs.filter((r) => r.method === 'DELETE').map((r) => r.key!);
const segIds = (m: Manifest): string[] => m.files.flatMap((f) => f.segments.map((s) => s.id));

/** The cross-project files of `agent`'s root that an upload filters (relPaths). */
const SHARED_FILES: Record<SyncedAgent, string[]> = {
  'claude-code': [],
  codex: [],
  junie: ['index.jsonl'],
  pi: [],
  copilot: [],
  grok: [],
  antigravity: ['history.jsonl'],
  freehand: [],
};

describe('every synced connector', () => {
  it.each(SYNCED_AGENTS)(
    '%s: uploads the opted session with every companion and filtered shared file, and no trace of a never-opted one',
    async (agent) => {
      const { opted, never } = matrix.get(agent)!;
      const bucket = await newBucket();

      const res = await bucket.push([opted.cwd]);

      expect(res).toMatchObject({ status: 'pushed', skipped: [] });
      const m = bucket.manifest();
      const root = box.localRoots[agent];
      expect(m.files.map((f) => `${f.agent}/${f.root}/${f.relPath}`).sort()).toEqual(
        [...opted.files.map((p) => relTo(root, p)), ...SHARED_FILES[agent]]
          .map((rel) => `${agent}/${DEFAULT_ROOT[agent]}/${rel}`)
          .sort(),
      );
      for (const path of opted.files) {
        const entry = fileEntry(m, relTo(root, path), agent);
        expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(path));
      }
      expect(m.projects).toEqual([{ cwd: opted.cwd }]);

      const text = bucketText(bucket.fake, keys);
      expect(text).toContain(opted.prompt);
      for (const needle of [never.prompt, never.id, never.cwd]) expect(text).not.toContain(needle);
    },
  );
});

describe('turned-off and never-opted projects', () => {
  it("keeps a turned-off project's entry, uploads none of its new activity, lists no never-opted one", async () => {
    const p1 = newClaudeProject('on-a');
    const p2 = newClaudeProject('on-b');
    const p3 = newClaudeProject('never');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p1.cwd, p2.cwd]);
    const p2Entry = JSON.stringify(fileEntry(bucket.manifest(), p2.relPath));
    const later = `after-turn-off-${hex()}`;
    appendFileSync(p1.path, nextTurn(p1));
    appendFileSync(p2.path, nextTurn(p2, later));
    bucket.mark();

    // P2 turned off: only P1 stays opted.
    const res = await bucket.push([p1.cwd]);

    expect(res).toMatchObject({ status: 'pushed', seq: 2, filesUploaded: 1, segmentsUploaded: 1 });
    const m = bucket.manifest();
    expect(JSON.stringify(fileEntry(m, p2.relPath))).toBe(p2Entry);
    const p1Segments = new Set(fileEntry(m, p1.relPath).segments.map((s) => segmentKey(machineId, s.id)));
    for (const put of segmentPuts(bucket.since())) expect(p1Segments.has(put.key!)).toBe(true);
    expect(m.projects.map((p) => p.cwd).sort()).toEqual([p1.cwd, p2.cwd].sort());
    expect(m.files.some((f) => f.relPath === p3.relPath)).toBe(false);

    const text = bucketText(bucket.fake, keys);
    expect(text).not.toContain(later);
    for (const needle of [p3.prompt, p3.sessionId, p3.cwd]) expect(text).not.toContain(needle);
  });
});

describe('mirror files', () => {
  it('never uploads a mirrored session, even one in the same project as an opted local session', async () => {
    const other = randomUUID();
    writeMirrorMachine(box.mirrorDir, other, { id: other, name: 'other-box' });
    const local = new Map<SyncedAgent, { cwd: string; prompt: string }>();
    const mirrored: { id: string; prompt: string }[] = [];
    for (const agent of SYNCED_AGENTS) {
      const cwd = `/tmp/matrix-shared-cwd-${agent}-${hex()}`;
      const prompt = `local-${hex(6)}`;
      const localId = agent === 'junie' ? `session-${randomUUID()}` : randomUUID();
      writeAgentSession(agent, box.localRoots[agent], { sessionId: localId, cwd, prompt });
      local.set(agent, { cwd, prompt });
      const id = agent === 'junie' ? `session-${randomUUID()}` : randomUUID();
      const mirrorPrompt = `mirrored-${hex(6)}`;
      writeAgentSession(agent, mirrorRoot(box.mirrorDir, other, agent), { sessionId: id, cwd, prompt: mirrorPrompt });
      mirrored.push({ id, prompt: mirrorPrompt });
    }
    await reindex();
    const indexed = await rows(`SELECT count(*) AS n FROM sessions WHERE machine_id = '${other}'`);
    expect(Number(indexed[0]!.n)).toBe(SYNCED_AGENTS.length);
    const bucket = await newBucket();

    const res = await bucket.push([...local.values()].map((l) => l.cwd));

    expect(res.skipped).toEqual([]);
    const m = bucket.manifest();
    const text = bucketText(bucket.fake, keys);
    for (const { prompt } of local.values()) expect(text).toContain(prompt);
    for (const { id, prompt } of mirrored) {
      expect(m.files.some((f) => f.relPath.includes(id))).toBe(false);
      expect(text).not.toContain(prompt);
      expect(text).not.toContain(id);
    }
  });

  it('never considers a mirrored file that lies under a local source dir without being found there', async () => {
    const other = randomUUID();
    writeMirrorMachine(box.mirrorDir, other, { id: other, name: 'nested-box' });
    const cwd = `/tmp/matrix-nested-${hex()}`;
    const prompt = `nested-${hex(6)}`;
    writeAgentSession('copilot', mirrorRoot(box.mirrorDir, other, 'copilot'), { sessionId: randomUUID(), cwd, prompt });
    // Copilot discovers only <root>/<session>/events.jsonl, so a local root one
    // level above the mirror's finds nothing, yet the mirrored copy lies under it.
    const saved = process.env.COPILOT_SESSIONS_DIR;
    process.env.COPILOT_SESSIONS_DIR = join(box.mirrorDir, other, 'copilot');
    try {
      await reindex();
      expect(await rows(`SELECT machine_id FROM sessions WHERE cwd = '${cwd}'`)).toEqual([{ machine_id: other }]);
      const bucket = await newBucket();

      const res = await bucket.push([cwd]);

      expect(res).toMatchObject({ status: 'unchanged', skipped: [] });
      expect(bucket.fake.objects.size).toBe(0);
    } finally {
      process.env.COPILOT_SESSIONS_DIR = saved;
      await reindex();
    }
  });

  it('never uploads from the mirror through a local source dir pointed into it', async () => {
    const other = randomUUID();
    writeMirrorMachine(box.mirrorDir, other, { id: other, name: 'pointed-box' });
    const inMirror = mirrorRoot(box.mirrorDir, other, 'claude-code');
    const cwd = `/tmp/matrix-pointed-${hex()}`;
    const prompt = `pointed-${hex(6)}`;
    writeAgentSession('claude-code', inMirror, { sessionId: randomUUID(), cwd, prompt });
    const saved = process.env.CLAUDE_PROJECTS_DIR;
    process.env.CLAUDE_PROJECTS_DIR = inMirror;
    try {
      await reindex();
      const bucket = await newBucket();

      const res = await bucket.push([cwd]);

      expect(res.status).toBe('unchanged');
      expect(res.skipped.map((s) => s.reason)).toEqual(['outside-root']);
      expect(JSON.stringify(res)).not.toContain(prompt);
      expect(bucket.fake.objects.size).toBe(0);
    } finally {
      process.env.CLAUDE_PROJECTS_DIR = saved;
      await reindex();
    }
  });
});

describe.skipIf(process.platform === 'win32')('containment', () => {
  const outside = join(box.work, 'outside');

  it('skips a transcript symlinked out of its root, and its companions, reporting only its relPath', async () => {
    const id = randomUUID();
    const cwd = `/tmp/matrix-linked-file-${hex()}`;
    const prompt = `linked-file-${hex(6)}`;
    // Written where it belongs, then moved out and linked back in.
    const real = writeAgentSession('copilot', join(outside, 'copilot'), { sessionId: id, cwd, prompt });
    const dir = join(box.localRoots.copilot, id);
    mkdirSync(dir, { recursive: true });
    symlinkSync(real, join(dir, 'events.jsonl'));
    writeFileSync(join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nname: ${prompt}\n`);
    await reindex();
    const bucket = await newBucket();

    const res = await bucket.push([cwd]);

    expect(res.status).toBe('unchanged');
    expect(res.skipped).toEqual([{ relPath: `${id}/events.jsonl`, agent: 'copilot', reason: 'outside-root' }]);
    expect(JSON.stringify(res)).not.toContain(outside);
    expect(bucket.fake.objects.size).toBe(0);
  });

  it('skips a transcript reachable only through a symlinked dir, and its shared-file line', async () => {
    // A session in the same project makes index.jsonl upload, filtered.
    const kept = writeFullSession('junie', box.localRoots.junie, 'kept');
    const keptCwd = kept.cwd;
    const id = `session-${randomUUID()}`;
    const prompt = `linked-dir-${hex(6)}`;
    const realDir = join(outside, 'junie', id);
    mkdirSync(realDir, { recursive: true });
    writeFileSync(
      join(realDir, 'events.jsonl'),
      jsonl([{ kind: 'UserPromptEvent', prompt }, { kind: 'SendToAgentEvent' }]),
    );
    symlinkSync(realDir, join(box.localRoots.junie, id));
    appendFileSync(
      join(box.localRoots.junie, 'index.jsonl'),
      jsonl([{ sessionId: id, createdAt: T0, updatedAt: T0, projectDir: keptCwd, taskName: prompt }]),
    );
    await reindex();
    const linked = await rows(`SELECT project_cwd FROM sessions WHERE id = '${id}'`);
    expect(linked).toEqual([{ project_cwd: keptCwd }]);
    const bucket = await newBucket();

    const res = await bucket.push([keptCwd]);

    expect(res.skipped).toEqual([{ relPath: `${id}/events.jsonl`, agent: 'junie', reason: 'outside-root' }]);
    expect(JSON.stringify(res)).not.toContain(outside);
    const m = bucket.manifest();
    expect(m.files.map((f) => f.relPath).sort()).toEqual(
      [relTo(box.localRoots.junie, kept.files[0]!), 'index.jsonl'].sort(),
    );
    const text = bucketText(bucket.fake, keys);
    expect(text).toContain(kept.prompt);
    expect(text).not.toContain(prompt);
    expect(text).not.toContain(id);
  });

  it('leaves out a companion that is a symlink out of its session dir', async () => {
    const s = writeFullSession('claude-code', box.localRoots['claude-code'], 'linked-meta');
    const meta = s.files.find((f) => f.endsWith('.meta.json'))!;
    const secret = `linked-meta-${hex(6)}`;
    const target = join(outside, `meta-${hex()}.json`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(target, JSON.stringify({ agentType: 'Explore', description: secret }));
    rmSync(meta);
    symlinkSync(target, meta);
    await reindex();
    const bucket = await newBucket();

    const res = await bucket.push([s.cwd]);

    expect(res).toMatchObject({ status: 'pushed', skipped: [] });
    const root = box.localRoots['claude-code'];
    expect(bucket.manifest().files.map((f) => f.relPath).sort()).toEqual(
      s.files.filter((f) => f !== meta).map((f) => relTo(root, f)).sort(),
    );
    expect(bucketText(bucket.fake, keys)).not.toContain(secret);
  });
});

/** Byte equality without a diff: a failed toEqual on megabytes renders the whole buffer. */
const sameBytes = (a: Buffer, b: Buffer): boolean => a.equals(b);

/** About `bytes` of extra rows of `p`'s session, each line ~4 KiB. */
function bulk(p: Project, bytes: number): string {
  const lines: string[] = [];
  let size = 0;
  for (let n = 0; size < bytes; n++) {
    const line = `${JSON.stringify({
      type: 'user',
      sessionId: p.sessionId,
      cwd: p.cwd,
      isSidechain: false,
      uuid: `${p.sessionId}-bulk-${size}-${n}`,
      parentUuid: null,
      timestamp: '2026-06-01T10:03:00.000Z',
      message: { role: 'user', content: 'bulk' },
      // Not a column the projection reads: keeps the index small.
      padding: 'x'.repeat(4000),
    })}\n`;
    lines.push(line);
    size += line.length;
  }
  return lines.join('');
}

describe('multi-segment files', () => {
  it('appends past segment boundaries with continuing indexes, then compacts into fresh ids from index 0', async () => {
    const p = newClaudeProject('big');
    appendFileSync(p.path, bulk(p, 9 * 1024 * 1024));
    await reindex();
    const bucket = await newBucket();

    await bucket.push([p.cwd]);

    const first = fileEntry(bucket.manifest(), p.relPath);
    expect(first.segments.map((s) => s.size)).toEqual([MAX_SEGMENT_BYTES, statSync(p.path).size - MAX_SEGMENT_BYTES]);
    expect(sameBytes(reassemble(bucket.fake, keys, machineId, first), readFileSync(p.path))).toBe(true);

    // A tail crossing another 8 MiB boundary: two new segments, numbered 2 and 3.
    const tail = bulk(p, MAX_SEGMENT_BYTES + 512 * 1024);
    appendFileSync(p.path, tail);
    bucket.mark();
    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'pushed', segmentsUploaded: 2 });
    const grown = fileEntry(bucket.manifest(), p.relPath);
    expect(grown.segments.slice(0, 2)).toEqual(first.segments);
    const appended = grown.segments.slice(2);
    expect(appended.map((s) => s.size)).toEqual([MAX_SEGMENT_BYTES, Buffer.byteLength(tail) - MAX_SEGMENT_BYTES]);
    expect(segmentPuts(bucket.since()).map((r) => r.key)).toEqual(appended.map((s) => segmentKey(machineId, s.id)));
    // reassemble opens each segment with its position as the AAD index and checks every sha256.
    expect(sameBytes(reassemble(bucket.fake, keys, machineId, grown), readFileSync(p.path))).toBe(true);

    // Small appends, one segment each, until the file holds too many segments.
    let prev = grown;
    let appends = 0;
    for (;;) {
      appendFileSync(p.path, nextTurn(p));
      await bucket.push([p.cwd]);
      appends++;
      const cur = fileEntry(bucket.manifest(), p.relPath);
      if (cur.segments.length < prev.segments.length) break;
      expect(cur.segments.length).toBe(prev.segments.length + 1);
      expect(sameBytes(reassemble(bucket.fake, keys, machineId, cur), readFileSync(p.path))).toBe(true);
      prev = cur;
      expect(appends).toBeLessThan(40);
    }
    expect(needsCompaction(prev.segments.length + 1, statSync(p.path).size)).toBe(true);
    expect(needsCompaction(prev.segments.length, statSync(p.path).size)).toBe(false);

    const compacted = fileEntry(bucket.manifest(), p.relPath);
    const size = statSync(p.path).size;
    expect(compacted.segments).toHaveLength(Math.ceil(size / MAX_SEGMENT_BYTES));
    const oldIds = prev.segments.map((s) => s.id);
    for (const s of compacted.segments) expect(oldIds).not.toContain(s.id);
    expect(sameBytes(reassemble(bucket.fake, keys, machineId, compacted), readFileSync(p.path))).toBe(true);
    const gc = (JSON.parse(readFileSync(bucket.statePath, 'utf8')) as { gc: Record<string, unknown> }).gc;
    expect(Object.keys(gc).sort()).toEqual([...oldIds].sort());
  });
});

describe('segment GC', () => {
  const seg = (id: string): string => segmentKey(machineId, id);
  const state = (b: Bucket): { gc: Record<string, { firstUnreferencedAt: number; sightings: number }> } =>
    JSON.parse(readFileSync(b.statePath, 'utf8'));

  afterEach(() => {
    clock.now = T0;
  });

  it('deletes retired segments only past the grace period, after two sightings, and after a commit', async () => {
    const p = newClaudeProject('gc-rewrite');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const retired = segIds(bucket.manifest());
    writeFileSync(p.path, nextTurn(p, 'rewritten'));
    await bucket.push([p.cwd]);
    expect(Object.keys(state(bucket).gc)).toEqual(retired);
    for (const id of retired) expect(bucket.fake.objects.has(seg(id))).toBe(true);
    bucket.mark();

    clock.now = T0 + GC_GRACE_MS - 1;
    await bucket.push([p.cwd]);
    expect(deletedKeys(bucket.since())).toEqual([]);

    // Past the grace period, but this push dies at its manifest PUT: nothing is collected.
    clock.now = T0 + GC_GRACE_MS;
    appendFileSync(p.path, nextTurn(p));
    bucket.fake.failNext({ status: 500, code: 'InternalError' }, isManifestPut);
    await expect(bucket.push([p.cwd])).rejects.toThrow();
    expect(deletedKeys(bucket.since())).toEqual([]);
    for (const id of retired) expect(bucket.fake.objects.has(seg(id))).toBe(true);

    bucket.mark();
    const res = await bucket.push([p.cwd]);

    expect(res).toMatchObject({ status: 'pushed', segmentsDeleted: retired.length });
    const reqs = bucket.since();
    expect(deletedKeys(reqs)).toEqual(retired.map(seg));
    const commitAt = reqs.findIndex(isManifestPut);
    const firstDelete = reqs.findIndex((r) => r.method === 'DELETE');
    expect(commitAt).toBeGreaterThanOrEqual(0);
    expect(firstDelete).toBeGreaterThan(commitAt);
    for (const id of retired) expect(bucket.fake.objects.has(seg(id))).toBe(false);
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(p.path));
  });

  it('keeps a retired segment through its first sighting even past the grace period', async () => {
    const p = newClaudeProject('gc-once');
    await reindex();
    const bucket = await newBucket();
    clock.now = T0;
    await bucket.push([p.cwd]);
    const retired = segIds(bucket.manifest());
    writeFileSync(p.path, nextTurn(p, 'rewritten once'));
    // The commit records the retired ids; the process then dies during the GC
    // pass that follows (its LIST), so no sighting was ever saved.
    let atList: Buffer | undefined;
    bucket.fake.onRequest = (r) => {
      if (r.method === 'GET' && r.key === undefined) atList ??= readFileSync(bucket.statePath);
    };
    clock.now = T0 + GC_GRACE_MS;
    await bucket.push([p.cwd]);
    bucket.fake.onRequest = undefined;
    writeFileSync(bucket.statePath, atList!);
    expect(Object.fromEntries(retired.map((id) => [id, state(bucket).gc[id]!.sightings]))).toEqual(
      Object.fromEntries(retired.map((id) => [id, 0])),
    );
    bucket.mark();

    clock.now = T0 + 3 * GC_GRACE_MS;
    await bucket.push([p.cwd]);
    expect(deletedKeys(bucket.since())).toEqual([]);

    await bucket.push([p.cwd]);
    expect(deletedKeys(bucket.since())).toEqual(retired.map(seg));
  });

  it('finds the orphans of a push that died before its manifest and deletes them after the grace period', async () => {
    const p = newClaudeProject('gc-orphan');
    await reindex();
    const bucket = await newBucket();
    clock.now = T0;
    await bucket.push([p.cwd]);
    const referenced = segIds(bucket.manifest());
    appendFileSync(p.path, nextTurn(p));
    bucket.mark();
    bucket.fake.failNext({ status: 500, code: 'InternalError' }, isManifestPut);
    await expect(bucket.push([p.cwd])).rejects.toThrow();
    const orphans = segmentPuts(bucket.since()).map((r) => r.key!);
    expect(orphans).toHaveLength(1);

    // The next push re-uploads the tail under a new id and owes a sweep, which adopts the orphan.
    clock.now = T0 + 60 * 60 * 1000;
    await bucket.push([p.cwd]);
    const m = bucket.manifest();
    expect(segIds(m).map(seg)).not.toContain(orphans[0]);
    bucket.mark();

    clock.now = T0 + 60 * 60 * 1000 + GC_GRACE_MS - 1;
    await bucket.push([p.cwd]);
    expect(deletedKeys(bucket.since())).toEqual([]);

    clock.now = T0 + 60 * 60 * 1000 + GC_GRACE_MS;
    await bucket.push([p.cwd]);
    expect(deletedKeys(bucket.since())).toEqual(orphans);
    for (const id of [...referenced, ...segIds(m)]) expect(bucket.fake.objects.has(seg(id))).toBe(true);
  });

  it("never lists, records, or deletes another machine's segments, even one sharing a deleted id", async () => {
    const other = randomUUID();
    const p = newClaudeProject('gc-other');
    await reindex();
    const bucket = await newBucket();
    const plantedIds = [newSegmentId(), newSegmentId()];
    const plant = (ids: string[]) => {
      for (const id of ids) {
        bucket.fake.objects.set(segmentKey(other, id), { body: randomBytes(64), etag: `"${hex()}"` });
      }
    };
    plant(plantedIds);
    clock.now = T0;
    await bucket.push([p.cwd]);
    const retired = segIds(bucket.manifest());
    plant(retired);
    writeFileSync(p.path, nextTurn(p, 'rewritten other'));
    await bucket.push([p.cwd]);
    bucket.mark();

    clock.now = T0 + 2 * GC_GRACE_MS;
    await bucket.push([p.cwd]);
    clock.now = T0 + 4 * GC_GRACE_MS;
    await bucket.push([p.cwd]);

    const all = bucket.fake.requests;
    const lists = all.filter((r) => r.method === 'GET' && r.key === undefined);
    expect(lists.length).toBeGreaterThan(0);
    for (const l of lists) expect(l.query.prefix).toBe(`${machinePrefix(machineId)}seg/`);
    expect(deletedKeys(all)).toEqual(retired.map(seg));
    for (const id of [...plantedIds, ...retired]) expect(bucket.fake.objects.has(segmentKey(other, id))).toBe(true);
    for (const id of plantedIds) expect(Object.keys(state(bucket).gc)).not.toContain(id);
  });

  it('never deletes a segment the manifest references, whatever the local GC state claims', async () => {
    const p = newClaudeProject('gc-referenced');
    await reindex();
    const bucket = await newBucket();
    clock.now = T0;
    await bucket.push([p.cwd]);
    const referenced = segIds(bucket.manifest());
    // A stale or hand-edited state that lists the live segments as long unreferenced.
    const s = JSON.parse(readFileSync(bucket.statePath, 'utf8')) as Record<string, unknown>;
    const longUnreferenced = { firstUnreferencedAt: T0 - 10 * GC_GRACE_MS, sightings: 9 };
    s.gc = Object.fromEntries(referenced.map((id) => [id, longUnreferenced]));
    writeFileSync(bucket.statePath, JSON.stringify(s));
    bucket.mark();

    clock.now = T0 + 2 * GC_GRACE_MS;
    await bucket.push([p.cwd]);
    await bucket.push([p.cwd]);

    expect(deletedKeys(bucket.since())).toEqual([]);
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(reassemble(bucket.fake, keys, machineId, entry)).toEqual(readFileSync(p.path));
  });
});

describe('keys', () => {
  it('refuses keys that do not open the remote manifest even when its cached ETag still matches', async () => {
    const p = newClaudeProject('other-keys');
    await reindex();
    const bucket = await newBucket();
    await bucket.push([p.cwd]);
    const uploaded = readFileSync(p.path);
    appendFileSync(p.path, nextTurn(p));
    const otherKeys = await deriveKeys(`another passphrase ${hex()}`, floorKdf());
    bucket.mark();

    // Without the check, the 304 let this push seal new segments and the
    // manifest under other keys, over segments sealed with the first ones.
    await expect(bucket.push([p.cwd], { keys: otherKeys })).rejects.toMatchObject({
      name: 'ManifestUnreadableError',
      reason: 'auth',
    });

    expect(bucket.since().filter((r) => r.method === 'PUT' || r.method === 'DELETE')).toEqual([]);
    const entry = fileEntry(bucket.manifest(), p.relPath);
    expect(sameBytes(reassemble(bucket.fake, keys, machineId, entry), uploaded)).toBe(true);
    expect(await bucket.push([p.cwd])).toMatchObject({ status: 'pushed', seq: 2 });
  });
});

describe('secrets', () => {
  it('keeps credentials, keys, and git tokens out of logs, errors, results, push state, and the manifest', async () => {
    const s3Secret = `s3-secret-${hex(16)}`;
    const token = `ghp_${randomBytes(18).toString('hex')}`;
    const otherPassphrase = `wrong passphrase ${hex(12)}`;
    const otherKeys = await deriveKeys(otherPassphrase, floorKdf());
    const repo = join(box.work, `repo-${hex()}`);
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'config'), `[remote "origin"]\n\turl = https://${token}@github.com/o/r.git\n`);
    const p = newClaudeProject('secrets', repo);
    await reindex();
    const bucket = await newBucket({ secretAccessKey: s3Secret });
    const wrongSecret = clientFor(bucket.fake, `${s3Secret}-wrong`);

    const logged: string[] = [];
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => inspect(a, { depth: 10 })).join(' '));
      }),
    );
    const results: PushResult[] = [];
    const errors: unknown[] = [];
    const attempt = async (fn: () => Promise<PushResult>) => {
      try {
        results.push(await fn());
      } catch (err) {
        errors.push(err);
      }
    };
    try {
      await attempt(() => bucket.push([p.cwd]));
      appendFileSync(p.path, nextTurn(p));
      // Both attempts of the segment PUT fail.
      for (let i = 0; i < 2; i++) {
        bucket.fake.failNext({ status: 500, code: 'InternalError' }, isSegmentPut);
      }
      await attempt(() => bucket.push([p.cwd]));
      const isManifestGet = (r: FakeRequest): boolean => r.method === 'GET' && r.key === manifestKey(machineId);
      bucket.fake.failNext({ status: 403, code: 'AccessDenied' }, isManifestGet);
      await attempt(() => bucket.push([p.cwd]));
      bucket.fake.failNext({ status: 403, code: 'AccessDenied' }, isManifestPut);
      await attempt(() => bucket.push([p.cwd]));
      await attempt(() => bucket.push([p.cwd], { client: wrongSecret }));
      await attempt(() => bucket.push([p.cwd], { keys: otherKeys }));
      await attempt(() => bucket.push([p.cwd]));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(errors).toHaveLength(5);
    expect(results.map((r) => r.status)).toEqual(['pushed', 'pushed']);
    const manifest = bucket.manifest();
    expect(manifest.projects).toEqual([{ cwd: repo }]);

    const errorText = (err: unknown): string => {
      const parts: string[] = [inspect(err, { depth: 10, showHidden: true })];
      for (let e: unknown = err; e instanceof Error; e = e.cause) parts.push(e.message, e.stack ?? '');
      return parts.join('\n');
    };
    const haystacks: Record<string, string> = {
      logs: logged.join('\n'),
      errors: errors.map(errorText).join('\n'),
      results: JSON.stringify(results),
      state: readFileSync(bucket.statePath, 'utf8'),
      manifest: JSON.stringify(manifest),
      bucket: bucketText(bucket.fake, keys),
    };
    const secrets: Record<string, string> = { s3Secret, token, PASSPHRASE, otherPassphrase };
    for (const [name, k] of Object.entries({ ...keys, otherEnc: otherKeys.encKey, otherCheck: otherKeys.checkKey })) {
      secrets[`${name}.hex`] = k.toString('hex');
      secrets[`${name}.base64`] = k.toString('base64');
      secrets[`${name}.base64url`] = k.toString('base64url');
    }
    for (const [where, text] of Object.entries(haystacks)) {
      for (const [name, secret] of Object.entries(secrets)) {
        expect(text.includes(secret), `${name} in ${where}`).toBe(false);
      }
    }
  });
});
