import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { deleteSummary } from './antigravity-summaries-fixture.js';
import { namesFile, removeNames } from './codex-names-fixture.js';
import { hold, until } from './helpers.js';
import { DEFAULT_ROOT, SYNCED_AGENTS, type SyncedAgent } from './mirror-fixture.js';
import { bucketText, reassemble, requireManifest } from './sync-bucket-reader.js';
import {
  holds,
  newServer,
  openMachine,
  segmentUploads,
  strayObjects,
  takeDown,
  textUnder,
  traces,
  uploadedPaths,
  uploadedText,
  type Machine,
  type Server,
  type Session,
} from './sync-storages-fixture.js';
import { isManifestPut, isSegmentPut, nextTurn, writeFullSession, writes } from './sync-upload-fixture.js';

const STAYS = '/tmp/move/stays';

let work: Machine;
let reader: Machine;
let from: Server;
let to: Server;
let fromId: string;
let toId: string;
const staying: Session[] = [];
let projects = 0;

const newCwd = (label: string): string => `/tmp/move/${label}-${++projects}`;
const turn = (s: Session, text?: string): string => nextTurn({ ...s, sessionId: s.id }, text);
const isDelete = (r: { method: string }): boolean => r.method === 'DELETE';

/** A project with one session for each agent, uploaded to the storage it will leave. */
async function uploaded(label: string, agents: readonly SyncedAgent[]): Promise<{ cwd: string; sessions: Session[] }> {
  const cwd = newCwd(label);
  const sessions = agents.map((agent) => work.write(agent, cwd, label));
  await work.reindex();
  work.assign(cwd, fromId);
  await work.push();
  for (const s of sessions) expect(holds(from, work.id, s), `${s.agent} before the move`).toBe(true);
  return { cwd, sessions };
}

/** The files of the session leave this machine; its lines in a shared file do too, as when the agent deletes it. */
function vanish(s: Session, opts: { keepLine?: boolean } = {}): void {
  const root = work.box.localRoots[s.agent];
  const own = s.agent === 'claude-code' || s.agent === 'codex' || s.agent === 'pi' ? s.path : sessionDir(s);
  rmSync(own, { recursive: true });
  if (opts.keepLine) return;
  for (const name of ['index.jsonl', 'history.jsonl']) {
    const path = join(root, name);
    try {
      const lines = readFileSync(path, 'utf8').split('\n');
      writeFileSync(path, lines.filter((l) => !l.includes(s.id)).join('\n'));
    } catch {}
  }
  if (s.agent === 'antigravity') deleteSummary(root, s.id);
  if (s.agent === 'codex') removeNames(root, s.id);
}

function sessionDir(s: Session): string {
  let dir = dirname(s.path);
  while (!dir.endsWith(s.id)) dir = dirname(dir);
  return dir;
}

function expectMoved(cwd: string, sessions: readonly Session[]): void {
  for (const s of sessions) {
    expect(holds(to, work.id, s), `${s.agent} in the new storage`).toBe(true);
    expect(uploadedPaths(from, work.id), `${s.agent} in the old storage`).not.toContain(s.relPath);
  }
  expect(strayObjects(from, work.id)).toEqual([]);
  const text = bucketText(from.fake, from.keys);
  for (const trace of sessions.flatMap(traces)) expect(text).not.toContain(trace);
  expect(work.status(fromId).uploaded).not.toContain(cwd);
  expect(work.status(fromId).leaving.filter((l) => l.cwd === cwd)).toEqual([]);
  expect(work.status(fromId).moved.filter((m) => m.cwd === cwd)).toEqual([
    { cwd, at: expect.any(String), unknownFiles: 0 },
  ]);
  expect(work.status(toId).uploaded).toContain(cwd);
}

async function expectCountedOnce(sessions: readonly Session[], native: Record<string, unknown>[], usage: unknown): Promise<void> {
  const ids = sessions.map((s) => s.id);
  await reader.pull();
  expect(await reader.sessions(ids)).toEqual(native);
  expect(await reader.usage(ids)).toEqual(usage);
}

beforeAll(async () => {
  from = await newServer('from');
  to = await newServer('to');
  work = await openMachine('move-work');
  fromId = work.addStorage(from);
  toId = work.addStorage(to);
  for (const agent of ['claude-code', 'junie', 'antigravity', 'codex'] as const) staying.push(work.write(agent, STAYS, 'stays'));
  await work.reindex();
  work.assign(STAYS, fromId);
  await work.push();
  reader = await openMachine('move-reader');
  reader.addStorage(from, { download: true });
  reader.addStorage(to, { download: true });
});

afterEach(() => {
  from.fake.onRequest = undefined;
  to.fake.onRequest = undefined;
  for (const s of staying) expect(holds(from, work.id, s), `${s.agent} of the project that stays`).toBe(true);
});

describe('a project that moves', () => {
  it('is in the new storage only after one push, with no day of grace, and counts once throughout', async () => {
    const { cwd, sessions } = await uploaded('normal', SYNCED_AGENTS);
    const ids = sessions.map((s) => s.id);
    const native = await work.sessions(ids);
    const usage = await work.usage(ids);
    expect(native).toHaveLength(sessions.length);
    await expectCountedOnce(sessions, native, usage);
    const deletedEarly: string[] = [];
    from.fake.onRequest = (r) => {
      if (isDelete(r) && !sessions.every((s) => holds(to, work.id, s))) deletedEarly.push(r.key!);
    };
    const mark = from.fake.requests.length;

    work.assign(cwd, toId);
    await work.push();

    expectMoved(cwd, sessions);
    expect(from.fake.requests.slice(mark).filter(isDelete).length).toBeGreaterThanOrEqual(sessions.length);
    expect(deletedEarly).toEqual([]);
    await expectCountedOnce(sessions, native, usage);
    const publicOnly = await openMachine('move-public');
    publicOnly.addStorage(from, { download: true });
    await publicOnly.pull();
    const onDisk = textUnder(publicOnly.box.home);
    for (const trace of sessions.flatMap(traces)) expect(onDisk).not.toContain(trace);
  });

  it('is settled afterwards: the next push writes to neither storage', async () => {
    const { cwd, sessions } = await uploaded('settled', ['junie', 'antigravity', 'codex', 'claude-code']);
    vanish(sessions[0]!);
    await work.reindex();
    work.assign(cwd, toId);
    await work.push();
    const before = [from.fake.requests.length, to.fake.requests.length];
    await work.push();
    await work.push();
    expect(writes(from.fake.requests.slice(before[0]))).toEqual([]);
    expect(writes(to.fake.requests.slice(before[1]))).toEqual([]);
  });

  it('is told apart while it is uploaded, while it is deleted, and when it is done', async () => {
    const { cwd, sessions } = await uploaded('told', ['claude-code', 'pi']);
    work.assign(cwd, toId);
    let restore = takeDown(to);
    await work.push();
    expect(work.status(fromId)).toMatchObject({ uploaded: expect.arrayContaining([cwd]) });
    expect(work.status(fromId).leaving).toEqual([{ cwd, filesLeft: 2, sharedFiles: 0 }]);
    expect(work.status(fromId).moved.map((m) => m.cwd)).not.toContain(cwd);
    restore();

    restore = takeDown(from, isDelete);
    await work.push();
    const deleting = work.status(fromId);
    expect(deleting.uploaded).not.toContain(cwd);
    expect(deleting.leaving).toEqual([]);
    expect(deleting.moved).toContainEqual({ cwd, unknownFiles: 0 });
    expect(strayObjects(from, work.id).length).toBeGreaterThan(0);
    restore();

    // The objects are gone, but nothing has shown that yet.
    restore = takeDown(from, (r) => r.query['list-type'] === '2');
    await work.push();
    expect(work.status(fromId).moved).toContainEqual({ cwd, unknownFiles: 0 });
    restore();

    await work.push();
    expectMoved(cwd, sessions);
  });

  it('goes back and forth, with what was added in between', async () => {
    const { cwd, sessions } = await uploaded('back', ['claude-code', 'junie', 'antigravity', 'codex']);
    const [live, , gone] = sessions as [Session, Session, Session, Session];
    for (let round = 0; round < 2; round++) {
      work.assign(cwd, toId);
      await work.push();
      expectMoved(cwd, sessions);
      if (round === 0) vanish(gone);
      appendFileSync(live.path, turn(live, `there-${round}`));
      await work.reindex();

      work.assign(cwd, fromId);
      await work.push();
      for (const s of sessions) {
        expect(holds(from, work.id, s), `${s.agent} back`).toBe(true);
        expect(uploadedPaths(to, work.id)).not.toContain(s.relPath);
      }
      expect(uploadedText(from, work.id, live.agent, live.relPath)).toContain(`there-${round}`);
      expect(strayObjects(to, work.id)).toEqual([]);
      const text = bucketText(to.fake, to.keys);
      for (const trace of sessions.flatMap(traces)) expect(text).not.toContain(trace);
      expect(work.status(toId).moved).toContainEqual({ cwd, at: expect.any(String), unknownFiles: 0 });
      expect(work.status(fromId).moved.map((m) => m.cwd)).not.toContain(cwd);
      expect(work.status(fromId).uploaded).toContain(cwd);
    }
  });

  it('that is switched to no storage halfway keeps its uploads in both', async () => {
    const { cwd, sessions } = await uploaded('halfway', ['claude-code']);
    work.assign(cwd, toId);
    const restore = takeDown(from);
    await work.push();
    restore();
    work.assign(cwd, null);
    await work.push();
    await work.push();
    expect(holds(from, work.id, sessions[0]!)).toBe(true);
    expect(holds(to, work.id, sessions[0]!)).toBe(true);
    // Both downloads have the time of the source, so the default storage wins.
    await reader.pull();
    const { id } = sessions[0]!;
    const paths = await reader.rows(`SELECT DISTINCT file_path FROM events WHERE session_id = '${id}'`);
    expect(paths.map((r) => String(r.file_path).startsWith(reader.mirrorOf('default') + sep))).toEqual([true]);
  });
});

describe('the files beside a transcript', () => {
  const rootOf = (key: string): string => DEFAULT_ROOT[key.slice(0, key.indexOf('/')) as SyncedAgent];

  it.each([
    ['are on this machine', { gone: false, records: true }],
    ['are on this machine, and no record tells their project', { gone: false, records: false }],
    ['are only in the old storage', { gone: true, records: true }],
  ])('move with it, byte for byte, when they %s', async (_, { gone, records }) => {
    const full = SYNCED_AGENTS.map((agent) => writeFullSession(agent, work.box.localRoots[agent], 'beside'));
    await work.reindex();
    const textsIn = (server: Server): Map<string, string> => {
      const { files } = requireManifest(server.fake, server.keys, work.id);
      return new Map(
        files
          .filter((f) => full.some((s) => f.relPath.includes(s.id)))
          .map((f) => [`${f.agent}/${f.relPath}`, reassemble(server.fake, server.keys, work.id, f).toString('latin1')]),
      );
    };
    for (const s of full) work.assign(s.cwd, fromId);
    await work.push();
    const before = textsIn(from);
    expect(before.size).toBe(full.flatMap((s) => s.files).length);
    if (gone) for (const f of full.flatMap((s) => s.files)) rmSync(f);
    if (!records) {
      const state = JSON.parse(readFileSync(work.statePath(from), 'utf8'));
      const recorded = Object.keys(state.owners).length;
      for (const key of before.keys()) delete state.owners[key.replace('/', `/${rootOf(key)}/`)];
      expect(Object.keys(state.owners)).toHaveLength(recorded - before.size);
      writeFileSync(work.statePath(from), JSON.stringify(state));
    }
    await work.reindex();
    for (const s of full) work.assign(s.cwd, toId);

    await work.push();

    expect(textsIn(to)).toEqual(before);
    expect(textsIn(from)).toEqual(new Map());
    expect(strayObjects(from, work.id)).toEqual([]);
    const text = bucketText(from.fake, from.keys);
    for (const s of full) for (const trace of [s.cwd, s.id, s.prompt]) expect(text).not.toContain(trace);
  });
});

describe('what this machine no longer has', () => {
  it('is copied from the old storage as it was, for every agent', async () => {
    const { cwd, sessions } = await uploaded('vanished', SYNCED_AGENTS);
    // A second segment, so that the copy keeps their order.
    const claude = sessions.find((s) => s.agent === 'claude-code')!;
    appendFileSync(claude.path, turn(claude, 'second segment'));
    await work.reindex();
    await work.push();
    const ids = sessions.map((s) => s.id);
    const native = await work.sessions(ids);
    const usage = await work.usage(ids);
    for (const s of sessions) vanish(s);
    await work.reindex();
    expect(await work.sessions(ids)).toEqual([]);

    work.assign(cwd, toId);
    await work.push();

    expectMoved(cwd, sessions);
    expect(uploadedText(to, work.id, claude.agent, claude.relPath)).toContain('second segment');
    await expectCountedOnce(sessions, native, usage);
  });

  it('joins the lines of a shared file with those that are there and those that this machine still has', async () => {
    const { cwd, sessions: there } = await uploaded('lines-there', ['junie', 'antigravity', 'codex']);
    work.assign(cwd, toId);
    await work.push();
    const { cwd: next, sessions } = await uploaded('lines-next', ['junie', 'antigravity', 'codex', 'junie', 'antigravity', 'codex']);
    for (const s of sessions.slice(0, 3)) vanish(s);
    await work.reindex();
    work.assign(next, toId);

    await work.push();

    expectMoved(next, sessions);
    for (const s of there) expect(holds(to, work.id, s)).toBe(true);
    for (const [agent, name] of [
      ['junie', 'index.jsonl'],
      ['antigravity', 'history.jsonl'],
      ['antigravity', 'conversation_summaries.jsonl'],
      ['codex', 'session_index.jsonl'],
    ] as const) {
      const text = uploadedText(to, work.id, agent, name)!;
      for (const s of [...there, ...sessions].filter((x) => x.agent === agent)) {
        expect(text.split(s.id).length - 1, `lines of a ${agent} session`).toBe(1);
      }
    }
  });

  it('moves with its lines when the shared files are gone from here too', async () => {
    const agents = ['junie', 'antigravity', 'codex'] as const;
    const { cwd: first, sessions: there } = await uploaded('root-there', agents);
    work.assign(first, toId);
    await work.push();
    const { cwd, sessions } = await uploaded('root-gone', agents);
    const native = await work.sessions(sessions.map((s) => s.id));
    const gone = [...agents.map((agent) => work.box.localRoots[agent]), namesFile(work.box.localRoots.codex)];
    for (const path of gone) renameSync(path, `${path}-aside`);
    try {
      await work.reindex();
      work.assign(cwd, toId);
      await work.push();
      await work.push();

      for (const s of there) expect(holds(to, work.id, s), `the ${s.agent} session that was there`).toBe(true);
      expectMoved(cwd, sessions);
      await reader.pull();
      expect(await reader.sessions(sessions.map((s) => s.id))).toEqual(native);
    } finally {
      for (const path of gone) {
        rmSync(path, { recursive: true, force: true });
        renameSync(`${path}-aside`, path);
      }
      await work.reindex();
      await work.push();
    }
  });

  it('replaces an older copy in the new storage, and the old storage keeps the newer one until then', async () => {
    const { cwd, sessions } = await uploaded('newer', ['claude-code']);
    const s = sessions[0]!;
    work.assign(cwd, toId);
    let restore = takeDown(from);
    await work.push();
    restore();
    expect(holds(to, work.id, s)).toBe(true);
    // Back to the old storage, which gets more of it than the new one has.
    restore = takeDown(to);
    work.assign(cwd, fromId);
    appendFileSync(s.path, turn(s, 'only in the old one'));
    await work.reindex();
    await work.push();
    restore();
    vanish(s);
    await work.reindex();

    work.assign(cwd, toId);
    restore = takeDown(from, (r) => r.method === 'GET' && !!r.key?.includes('/seg/'));
    await work.push();
    expect(work.status(toId).lastPushError).toBeUndefined();
    expect(uploadedText(from, work.id, s.agent, s.relPath)).toContain('only in the old one');
    restore();

    await work.push();
    expect(uploadedText(to, work.id, s.agent, s.relPath)).toContain('only in the old one');
    expectMoved(cwd, sessions);
  });
});

describe('a file that is on this machine but not in the index', () => {
  it('moves with the project that was recorded for it, with its lines, and is settled then', async () => {
    const { cwd, sessions } = await uploaded('unlisted', ['junie', 'junie', 'claude-code']);
    const unlisted = sessions[0]!;
    const native = await work.sessions(sessions.map((s) => s.id));
    const index = join(work.box.localRoots.junie, 'index.jsonl');
    const lines = readFileSync(index, 'utf8').split('\n');
    writeFileSync(index, lines.filter((l) => !l.includes(unlisted.id)).join('\n'));
    await work.reindex();
    expect(statSync(unlisted.path).isFile()).toBe(true);
    expect(await work.rows(`SELECT path FROM files WHERE path = '${unlisted.path}'`)).toEqual([]);

    work.assign(cwd, toId);
    await work.push();

    expectMoved(cwd, sessions);
    expect(uploadedText(to, work.id, 'junie', unlisted.relPath)).toBe(readFileSync(unlisted.path, 'utf8'));
    await reader.pull();
    expect(await reader.sessions(sessions.map((s) => s.id))).toEqual(native);
    const before = [from.fake.requests.length, to.fake.requests.length];
    await work.push();
    expect(writes(from.fake.requests.slice(before[0]))).toEqual([]);
    expect(writes(to.fake.requests.slice(before[1]))).toEqual([]);
  });
});

describe('a storage that fails during a move', () => {
  it.each([
    ['is out of reach', () => true],
    ['refuses a transcript', isSegmentPut],
    ['refuses the manifest', isManifestPut],
  ])('deletes nothing from the old storage while the new one %s', async (_, match) => {
    const { cwd, sessions } = await uploaded('target-down', ['claude-code', 'junie', 'pi']);
    vanish(sessions[1]!);
    await work.reindex();
    work.assign(cwd, toId);
    const restore = takeDown(to, match);
    const before = uploadedPaths(from, work.id);

    await work.push();
    await work.push();

    expect(work.status(toId).lastPushError).toMatchObject({ code: 's3' });
    expect(work.status(fromId).lastPushError).toBeUndefined();
    expect(uploadedPaths(from, work.id)).toEqual(before);
    for (const s of sessions) expect(holds(from, work.id, s)).toBe(true);
    restore();
    await work.push();
    expectMoved(cwd, sessions);
  });

  it('deletes nothing after a restart until the new storage was reached again', async () => {
    const { cwd, sessions } = await uploaded('restart', ['claude-code']);
    work.assign(cwd, toId);
    let restore = takeDown(from);
    await work.push();
    restore();
    work.restart();
    restore = takeDown(to);
    await work.push();
    expect(holds(from, work.id, sessions[0]!)).toBe(true);
    restore();
    await work.push();
    expectMoved(cwd, sessions);
  });

  it('takes what is on this machine when the old storage cannot be read, and the rest later', async () => {
    const { cwd, sessions } = await uploaded('source-down', ['claude-code', 'junie', 'junie']);
    const [here, gone, alsoHere] = sessions as [Session, Session, Session];
    vanish(gone);
    await work.reindex();
    // Its lines are read from the storage then, not from the copy that the push state keeps.
    const state = JSON.parse(readFileSync(work.statePath(from), 'utf8'));
    writeFileSync(work.statePath(from), JSON.stringify({ ...state, sharedCache: {} }));
    work.assign(cwd, toId);
    const restore = takeDown(from);

    await work.push();

    expect(work.status(toId).lastPushError).toBeUndefined();
    expect(work.status(toId).lastPush?.outcome).toBe('pushed');
    expect(work.status(fromId).lastPushError).toMatchObject({ code: 's3' });
    expect(holds(to, work.id, here)).toBe(true);
    expect(holds(to, work.id, alsoHere)).toBe(true);
    expect(holds(from, work.id, gone)).toBe(true);
    restore();

    await work.push();
    expect([from, to].some((server) => holds(server, work.id, gone))).toBe(true);
    // The old storage may have given up the shared file while the new one was reading it.
    await work.push();
    expectMoved(cwd, sessions);
  });
});

describe('files of more than one project', () => {
  async function mixed(label: string): Promise<{ file: Session; other: string; cwd: string }> {
    const cwd = newCwd(label);
    const other = newCwd(`${label}-other`);
    const file = work.write('claude-code', cwd, label);
    const second = { ...file, sessionId: `${file.id}-second`, cwd: other };
    appendFileSync(file.path, nextTurn(second) + nextTurn(second));
    await work.reindex();
    work.assign(cwd, fromId);
    work.assign(other, fromId);
    await work.push();
    expect(uploadedPaths(from, work.id)).toContain(file.relPath);
    return { file, other, cwd };
  }

  it('stay in the old storage and are reported while one of the projects stays', async () => {
    const { file, other, cwd } = await mixed('mixed');
    const alone = work.write('claude-code', cwd, 'alone');
    await work.reindex();
    await work.push();
    work.assign(cwd, toId);

    await work.push();
    await work.push();

    expect(uploadedPaths(from, work.id)).toContain(file.relPath);
    expect(uploadedPaths(to, work.id)).not.toContain(file.relPath);
    expect(uploadedPaths(from, work.id)).not.toContain(alone.relPath);
    expect(holds(to, work.id, alone)).toBe(true);
    expect(work.status(fromId).leaving).toEqual([{ cwd, filesLeft: 1, sharedFiles: 1 }]);
    expect(work.status(fromId).uploaded).toEqual(expect.arrayContaining([cwd, other]));
    expect(work.status(fromId).moved.map((m) => m.cwd)).not.toContain(cwd);

    work.assign(other, toId);
    await work.push();
    expectMoved(cwd, [file, alone]);
    expect(work.status(fromId).uploaded).not.toContain(other);
  });

  it('stay when the projects go to different storages', async () => {
    const third = await newServer('third');
    const thirdId = work.addStorage(third);
    const { file, other, cwd } = await mixed('apart');
    work.assign(cwd, toId);
    work.assign(other, thirdId);

    await work.push();
    await work.push();

    expect(uploadedPaths(from, work.id)).toContain(file.relPath);
    expect(uploadedPaths(third, work.id)).toEqual([]);
    expect(work.status(fromId).leaving).toEqual(
      expect.arrayContaining([
        { cwd, filesLeft: 1, sharedFiles: 1 },
        { cwd: other, filesLeft: 1, sharedFiles: 1 },
      ]),
    );
    for (const c of [cwd, other]) work.assign(c, fromId);
    await work.push();
    await work.enter().scheduler.removeStorage(thirdId, { deleteDownloaded: true });
  });

  it('a file that left this machine keeps both projects', async () => {
    const { file, other, cwd } = await mixed('mixed-gone');
    rmSync(file.path);
    await work.reindex();
    work.assign(cwd, toId);
    await work.push();
    expect(uploadedPaths(from, work.id)).toContain(file.relPath);
    expect(uploadedPaths(to, work.id)).not.toContain(file.relPath);

    work.assign(other, toId);
    await work.push();
    expectMoved(cwd, [file]);
  });
});

describe('a change during a move', () => {
  it('to a transcript that the new storage has just taken reaches it with the next push', async () => {
    const { cwd, sessions } = await uploaded('grows', ['claude-code']);
    const s = sessions[0]!;
    work.assign(cwd, toId);
    const gate = hold(to.fake, isManifestPut);
    const pushing = work.push();
    await until(gate.held);
    appendFileSync(s.path, turn(s, 'grown meanwhile'));
    await work.reindex();
    gate.release();
    await pushing;
    expect([from, to].some((server) => holds(server, work.id, s))).toBe(true);

    await work.push();
    expect(uploadedText(to, work.id, s.agent, s.relPath)).toBe(readFileSync(s.path, 'utf8'));
    expectMoved(cwd, sessions);
  });

  it('to an older time is no reason to keep the file in the old storage', async () => {
    const { cwd, sessions } = await uploaded('restored', ['claude-code']);
    const s = sessions[0]!;
    const { mtimeMs } = statSync(s.path);
    appendFileSync(s.path, turn(s, 'with an older time'));
    utimesSync(s.path, mtimeMs / 1000 - 3600, mtimeMs / 1000 - 3600);
    await work.reindex();
    work.assign(cwd, toId);
    await work.push();
    expect(uploadedText(to, work.id, s.agent, s.relPath)).toContain('with an older time');
    expectMoved(cwd, sessions);
  });

  it('of the storage, while the old one is being emptied, leaves the session in one of them', async () => {
    const { cwd, sessions } = await uploaded('turned', ['claude-code', 'pi']);
    const gone = sessions[1]!;
    vanish(gone);
    await work.reindex();
    work.assign(cwd, toId);
    // The new storage has everything, and the old one is about to give it up.
    const gate = hold(from.fake, (r) => isManifestPut(r) && uploadedPaths(to, work.id).includes(gone.relPath));
    const emptying = work.push();
    await until(gate.held);

    work.assign(cwd, fromId);
    const { scheduler } = work.enter();
    const back = scheduler.pushStorage(toId);
    await Promise.race([back, new Promise((r) => setTimeout(r, 1000))]);
    gate.release();
    await Promise.all([emptying, back]);

    expect([from, to].filter((server) => holds(server, work.id, gone))).not.toEqual([]);
    await work.push();
    await work.push();
    for (const s of sessions) expect(holds(from, work.id, s)).toBe(true);
  });
});

describe('uploads during a move', () => {
  it('are made for the new storage only once', async () => {
    const { cwd } = await uploaded('once', ['claude-code', 'pi']);
    const uploads = [segmentUploads(from), segmentUploads(to)];
    work.assign(cwd, toId);
    await work.push();
    await work.push();
    expect([segmentUploads(from), segmentUploads(to)]).toEqual([uploads[0], uploads[1]! + 2]);
  });
});

