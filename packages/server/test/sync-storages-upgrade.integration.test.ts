import { beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bucketText, requireManifest } from './sync-bucket-reader.js';
import {
  filesUnder,
  holds,
  newServer,
  openMachine,
  segmentUploads,
  strayObjects,
  takeDown,
  traces,
  uploadedPaths,
  type Machine,
  type Server,
  type Session,
} from './sync-storages-fixture.js';
import { nextTurn } from './sync-upload-fixture.js';

const STAYS = '/tmp/upgrade/stays';
const LEAVES = '/tmp/upgrade/leaves';
const FORGOTTEN = randomUUID();

let work: Machine;
let peer: Machine;
let old: Server;
let added: Server;
let addedId: string;
const own: Session[] = [];
let remote: Session;

/** The state directory as versions with one storage wrote it: no owners, no moves, one status, one mirror. */
function asOneStorage(m: Machine, server: Server, projects = [STAYS, LEAVES]): void {
  const { config } = m.enter();
  const statePath = m.statePath(server);
  const { owners: _owners, moved: _moved, ...state } = JSON.parse(readFileSync(statePath, 'utf8'));
  writeFileSync(statePath, `${JSON.stringify(state)}\n`);

  const status = readdirSync(config.SYNC_STATE_DIR).find((name) => /^status-[0-9a-f]+\.json$/.test(name))!;
  const { uploaded: _uploaded, leaving: _leaving, moved: _statusMoved, ...facts } = JSON.parse(
    readFileSync(join(config.SYNC_STATE_DIR, status), 'utf8'),
  );
  rmSync(join(config.SYNC_STATE_DIR, status));
  writeFileSync(join(config.SYNC_STATE_DIR, 'status.json'), JSON.stringify(facts));
  writeFileSync(
    join(config.SYNC_STATE_DIR, 'sync.json'),
    JSON.stringify({ projects, forgotten: [FORGOTTEN] }),
  );
  rmSync(join(config.SYNC_STATE_DIR, 'storages.json'), { force: true });
  m.restart();
}

beforeAll(async () => {
  old = await newServer('old');
  added = await newServer('added');
  peer = await openMachine('upgrade-peer');
  const peerStorage = peer.addStorage(old);
  remote = peer.write('codex', '/tmp/upgrade/remote');
  await peer.reindex();
  peer.assign(remote.cwd, peerStorage);
  await peer.push();

  work = await openMachine('upgrade-work');
  work.addStorage(old, { download: true });
  own.push(work.write('claude-code', STAYS), work.write('junie', STAYS), work.write('junie', LEAVES), work.write('pi', LEAVES));
  await work.reindex();
  for (const cwd of [STAYS, LEAVES]) work.assign(cwd, 'default');
  await work.push();
  await work.pull();
  asOneStorage(work, old);
});

describe('a state directory of a version with one storage', () => {
  it('is the default storage, with its projects, status, forgotten machines and downloads', async () => {
    const { storages } = work.enter();
    expect(storages.syncStorages().map((s) => [s.id, s.bucket, s.download])).toEqual([['default', old.fake.bucket, true]]);
    expect(storages.loadSyncPrefs()).toEqual({ projects: [STAYS, LEAVES], forgotten: [FORGOTTEN] });
    expect(work.status('default')).toMatchObject({ lastPush: { outcome: 'pushed' }, lastPull: { outcome: 'done' } });
    expect(existsSync(join(work.box.mirrorDir, peer.id))).toBe(true);
    await work.reindex();
    expect((await work.sessions()).map((r) => r.id)).toEqual([...own, remote].map((s) => s.id).sort());
  });

  it('uploads and downloads nothing again, before and after a second storage is added', async () => {
    const uploads = segmentUploads(old);
    const paths = uploadedPaths(old, work.id);
    const mirrored = filesUnder(work.box.mirrorDir);

    await work.push();
    await work.pull();
    addedId = work.addStorage(added, { download: true });
    await work.push();
    await work.pull();

    expect(addedId).not.toBe('default');
    expect(segmentUploads(old)).toBe(uploads);
    expect(uploadedPaths(old, work.id)).toEqual(paths);
    expect(segmentUploads(added)).toBe(0);
    expect(filesUnder(work.box.mirrorDir)).toEqual(mirrored);
    expect(work.status('default').lastPull).toMatchObject({ outcome: 'done', filesWritten: 0, filesPruned: 0 });
    expect(work.status('default').uploaded.sort()).toEqual([LEAVES, STAYS]);
  });

  it('uploads only what is new to the old storage once projects use both', async () => {
    const mine = work.write('claude-code', '/tmp/upgrade/new-project');
    appendFileSync(own[0]!.path, nextTurn({ ...own[0]!, sessionId: own[0]!.id }));
    await work.reindex();
    work.assign(mine.cwd, addedId);
    const uploads = segmentUploads(old);

    await work.push();

    expect(segmentUploads(old)).toBe(uploads + 1);
    expect(holds(added, work.id, mine)).toBe(true);
    expect(uploadedPaths(added, work.id)).toEqual([mine.relPath]);
  });

  it('counts an uploaded file whose project no record tells, and leaves it where it is', async () => {
    // As a file that was gone before the update, so that no push of this version saw its project.
    const vanished = own[3]!;
    const state = JSON.parse(readFileSync(work.statePath(old), 'utf8'));
    writeFileSync(work.statePath(old), JSON.stringify({ ...state, owners: {} }));
    renameSync(vanished.path, join(work.box.work, 'vanished.jsonl'));
    await work.reindex();
    work.assign(LEAVES, addedId);

    await work.push();

    expect(holds(added, work.id, own[2]!)).toBe(true);
    expect(uploadedPaths(old, work.id)).toContain(vanished.relPath);
    expect(uploadedPaths(old, work.id)).not.toContain(own[2]!.relPath);
    expect(uploadedPaths(added, work.id)).not.toContain(vanished.relPath);
    expect(work.status('default')).toMatchObject({
      uploaded: [STAYS],
      moved: [{ cwd: LEAVES, unknownFiles: 1, at: expect.any(String) }],
    });
  });
});

describe('files that left this machine before the update', () => {
  const PUBLIC = '/tmp/upgrade/open-project';
  const PRIVATE = '/tmp/upgrade/secret-project';

  function vanish(m: Machine, s: Session): void {
    if (s.agent !== 'junie') return rmSync(s.path);
    rmSync(dirname(s.path), { recursive: true });
    const index = join(m.box.localRoots.junie, 'index.jsonl');
    const lines = readFileSync(index, 'utf8').split('\n');
    writeFileSync(index, lines.filter((l) => !l.includes(s.id)).join('\n'));
  }

  /** Every project has a Claude Code and a Junie session in storage A, and `gone` more that only A still has. */
  async function updated(label: string, here: string[], gone: string): Promise<{ m: Machine; a: Server; left: Session[]; kept: Session[] }> {
    const a = await newServer(`${label}-a`);
    const m = await openMachine(`upgrade-${label}`);
    expect(m.addStorage(a)).toBe('default');
    const kept = here.flatMap((cwd) => [m.write('claude-code', cwd, 'here'), m.write('junie', cwd, 'here')]);
    const left = [m.write('claude-code', gone, 'gone'), m.write('junie', gone, 'gone')];
    const projects = [...new Set([...here, gone])];
    await m.reindex();
    for (const cwd of projects) m.assign(cwd, 'default');
    await m.push();
    for (const s of [...kept, ...left]) expect(holds(a, m.id, s)).toBe(true);
    for (const s of left) vanish(m, s);
    await m.reindex();
    expect(await m.sessions(left.map((s) => s.id))).toEqual([]);
    asOneStorage(m, a, projects);
    return { m, a, left, kept };
  }

  it('never reach the storage of another project once their own project has moved away', async () => {
    const { m, a, left, kept } = await updated('leak', [PRIVATE, PUBLIC], PRIVATE);
    const [b, c] = [await newServer('leak-b'), await newServer('leak-c')];
    const [bId, cId] = [m.addStorage(b), m.addStorage(c)];

    m.assign(PRIVATE, bId);
    await m.push();
    await m.push();

    const hidden = kept.filter((s) => s.cwd === PRIVATE);
    for (const s of hidden) expect(holds(b, m.id, s)).toBe(true);
    for (const s of left) expect(holds(a, m.id, s), `${s.agent} stays`).toBe(true);
    for (const s of hidden) expect(uploadedPaths(a, m.id)).not.toContain(s.relPath);
    expect(m.status('default').moved).toEqual([{ cwd: PRIVATE, at: expect.any(String), unknownFiles: left.length }]);

    m.assign(PUBLIC, cId);
    await m.push();
    await m.push();

    for (const s of kept.filter((s) => s.cwd === PUBLIC)) expect(holds(c, m.id, s)).toBe(true);
    expect(requireManifest(c.fake, c.keys, m.id).projects.map((p) => p.cwd)).toEqual([PUBLIC]);
    const text = bucketText(c.fake, c.keys);
    expect(text).toContain(PUBLIC);
    for (const trace of [...hidden, ...left].flatMap(traces)) expect(text).not.toContain(trace);
    for (const s of left) expect(holds(a, m.id, s), `${s.agent} still stays`).toBe(true);
    expect(m.status('default').moved).toContainEqual({ cwd: PUBLIC, at: expect.any(String), unknownFiles: left.length });
  });

  it.each([
    ['at once', false],
    ['after a push of this version', true],
  ])('move with the only project of the storage, %s', async (_, pushedBefore) => {
    const { m, a, left, kept } = await updated('only', [PRIVATE], PRIVATE);
    const b = await newServer('only-b');
    const bId = m.addStorage(b);
    if (pushedBefore) await m.push();

    m.assign(PRIVATE, bId);
    await m.push();

    for (const s of [...left, ...kept]) {
      expect(holds(b, m.id, s), `${s.agent} in the new storage`).toBe(true);
      expect(uploadedPaths(a, m.id)).not.toContain(s.relPath);
    }
    expect(strayObjects(a, m.id)).toEqual([]);
    expect(m.status('default')).toMatchObject({
      uploaded: [],
      leaving: [],
      moved: [{ cwd: PRIVATE, at: expect.any(String), unknownFiles: 0 }],
    });
  });

  it.each([
    ['holds other files', true],
    ['is empty', false],
  ])('do not make a move look done before the new storage, which %s, accepted a push', async (_, inUse) => {
    const { m, a, left } = await updated('unknown', [PUBLIC], PRIVATE);
    const b = await newServer('unknown-b');
    const bId = m.addStorage(b);
    if (inUse) {
      m.write('claude-code', '/tmp/upgrade/in-new-storage');
      await m.reindex();
      m.assign('/tmp/upgrade/in-new-storage', bId);
      await m.push();
    }
    const listed = (): string[] => requireManifest(a.fake, a.keys, m.id).projects.map((p) => p.cwd);
    m.restart();
    const restore = takeDown(b);
    m.assign(PRIVATE, bId);

    await m.push();
    await m.push();

    expect(m.status(bId).lastPushError).toMatchObject({ code: 's3' });
    expect(listed().sort()).toEqual([PUBLIC, PRIVATE].sort());
    expect(m.status('default').uploaded).toContain(PRIVATE);
    expect(m.status('default').moved).toEqual([]);
    restore();

    await m.push();
    await m.push();
    expect(m.status(bId).lastPushError).toBeUndefined();
    for (const s of left) expect(holds(a, m.id, s)).toBe(true);
    expect(m.status('default').moved).toEqual([{ cwd: PRIVATE, at: expect.any(String), unknownFiles: left.length }]);
    expect(listed()).toEqual([PUBLIC]);
  });
});
