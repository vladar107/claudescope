import { beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SYNCED_AGENTS } from './mirror-fixture.js';
import { bucketText } from './sync-bucket-reader.js';
import {
  filesUnder,
  holds,
  newServer,
  openMachine,
  segmentUploads,
  takeDown,
  textUnder,
  traces,
  uploadedPaths,
  type Machine,
  type Server,
  type Session,
} from './sync-storages-fixture.js';
import { nextTurn } from './sync-upload-fixture.js';

const PUBLIC = '/tmp/two/open-project';
const PRIVATE = '/tmp/two/secret-project';

const ids = (sessions: readonly Session[]): string[] => sessions.map((s) => s.id).sort();

let work: Machine;
let both: Machine;
let publicOnly: Machine;
let open: Server;
let secret: Server;
let workOpen: string;
let workSecret: string;
const openSessions: Session[] = [];
const secretSessions: Session[] = [];

beforeAll(async () => {
  open = await newServer('open');
  secret = await newServer('secret');
  work = await openMachine('two-work');
  workOpen = work.addStorage(open);
  workSecret = work.addStorage(secret);
  for (const agent of SYNCED_AGENTS) {
    openSessions.push(work.write(agent, PUBLIC, 'open'));
    secretSessions.push(work.write(agent, PRIVATE, 'secret'));
  }
  await work.reindex();
  work.assign(PUBLIC, workOpen);
  work.assign(PRIVATE, workSecret);
  await work.push();

  both = await openMachine('two-both');
  both.addStorage(open, { download: true });
  both.addStorage(secret, { download: true });
  publicOnly = await openMachine('two-public');
  publicOnly.addStorage(open, { download: true });
});

describe('two projects in two storages', () => {
  it('uploads each project to its storage only', () => {
    for (const s of openSessions) {
      expect(holds(open, work.id, s), `${s.agent} in its storage`).toBe(true);
      expect(uploadedPaths(secret, work.id), `${s.agent} in the other one`).not.toContain(s.relPath);
    }
    for (const s of secretSessions) {
      expect(holds(secret, work.id, s), `${s.agent} in its storage`).toBe(true);
      expect(uploadedPaths(open, work.id), `${s.agent} in the other one`).not.toContain(s.relPath);
    }
    expect(work.status(workOpen)).toMatchObject({ uploaded: [PUBLIC], leaving: [], moved: [] });
    expect(work.status(workSecret)).toMatchObject({ uploaded: [PRIVATE], leaving: [], moved: [] });
  });

  it('shows both on a machine that downloads both, as the source does, and keeps them over later pulls', async () => {
    await both.pull();
    const native = await work.sessions();
    expect(native).toHaveLength(openSessions.length + secretSessions.length);
    expect(await both.sessions()).toEqual(native);
    expect(await both.usage()).toEqual(await work.usage());

    const files = () => [filesUnder(both.mirrorOf('default')), filesUnder(join(both.box.home, 'mirrors'))];
    const before = files();
    expect(before[0]!.length).toBeGreaterThan(0);
    expect(before[1]!.length).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++) await both.pull();
    // Only one of the storages has something new, so only its pull goes past the unchanged manifest.
    appendFileSync(openSessions[0]!.path, nextTurn({ ...openSessions[0]!, sessionId: openSessions[0]!.id }));
    await work.reindex();
    await work.push();
    await both.pull();

    expect(files()).toEqual(before);
    expect(await both.sessions()).toEqual(await work.sessions());
  });

  it('gives a machine with the public storage no trace of the private project', async () => {
    await publicOnly.pull();

    expect((await publicOnly.sessions()).map((r) => r.id)).toEqual(ids(openSessions));
    const inBucket = bucketText(open.fake, open.keys);
    const onDisk = textUnder(publicOnly.box.home);
    for (const s of openSessions) expect(inBucket).toContain(s.prompt);
    for (const s of secretSessions) {
      for (const trace of traces(s)) {
        expect(inBucket, `${s.agent} in the bucket`).not.toContain(trace);
        expect(onDisk, `${s.agent} on the other machine`).not.toContain(trace);
      }
    }
  });

  it('uploads a transcript with a session of each project to neither storage', async () => {
    const mixed = work.write('claude-code', PUBLIC, 'mixed');
    const hidden = `${mixed.id}-hidden`;
    appendFileSync(mixed.path, nextTurn({ ...mixed, sessionId: hidden, cwd: PRIVATE }, 'hidden words'));
    appendFileSync(mixed.path, nextTurn({ ...mixed, sessionId: hidden, cwd: PRIVATE }, 'more hidden words'));
    await work.reindex();
    await work.push();

    for (const server of [open, secret]) {
      expect(uploadedPaths(server, work.id)).not.toContain(mixed.relPath);
      expect(bucketText(server.fake, server.keys)).not.toContain('hidden words');
    }
    rmSync(mixed.path);
    await work.reindex();
  });
});

describe('a storage out of reach', () => {
  it.each(['default', 'other'] as const)('does not hold up the push to the rest (%s is down)', async (which) => {
    const [down, up] = which === 'default' ? [open, secret] : [secret, open];
    const [downId, upId] = which === 'default' ? [workOpen, workSecret] : [workSecret, workOpen];
    const lost = work.write('claude-code', down === open ? PUBLIC : PRIVATE, 'waits');
    const sent = work.write('junie', up === open ? PUBLIC : PRIVATE, 'sent');
    await work.reindex();
    const restore = takeDown(down);

    await work.push();

    expect(holds(up, work.id, sent)).toBe(true);
    expect(work.status(upId).lastPushError).toBeUndefined();
    expect(work.status(downId).lastPushError).toMatchObject({ code: 's3', httpStatus: 500 });
    restore();
    expect(holds(down, work.id, lost)).toBe(false);

    await work.push();
    expect(holds(down, work.id, lost)).toBe(true);
    expect(work.status(downId).lastPushError).toBeUndefined();
  });

  it('keeps what was downloaded from it while the other one downloads', async () => {
    await both.pull();
    const before = await both.sessions();
    const mirrors = both.src.storages.syncStorages().map((s) => s.id);
    const [bothOpen, bothSecret] = [mirrors[0]!, mirrors[1]!];
    const kept = filesUnder(both.mirrorOf(bothSecret));
    const added = work.write('pi', PUBLIC, 'while-down');
    await work.reindex();
    await work.push();
    const restore = takeDown(secret);

    await both.pull();
    await both.pull();

    expect(both.status(bothOpen).lastPullError).toBeUndefined();
    expect(both.status(bothSecret).lastPullError).toMatchObject({ code: 's3', httpStatus: 500 });
    expect(filesUnder(both.mirrorOf(bothSecret))).toEqual(kept);
    expect((await both.sessions()).map((r) => r.id)).toEqual([...before.map((r) => r.id), added.id].sort());
    restore();
    await both.pull();
    expect(both.status(bothSecret).lastPullError).toBeUndefined();
  });

  it('reports a server that answers nothing at all as a network error of that storage', async () => {
    const gone = await newServer('gone');
    const id = work.addStorage(gone);
    const cwd = '/tmp/two/goes-nowhere';
    work.write('claude-code', cwd);
    const other = work.write('claude-code', PUBLIC, 'beside');
    await work.reindex();
    work.assign(cwd, id);
    await gone.fake.close();

    await work.push();

    expect(work.status(id).lastPushError?.code).toBe('network');
    expect(work.status(workOpen).lastPushError).toBeUndefined();
    expect(holds(open, work.id, other)).toBe(true);
    await work.enter().scheduler.removeStorage(id, { deleteDownloaded: true });
  });
});

describe('machines and downloads per storage', () => {
  it('a machine forgotten in one storage still comes from the other one', async () => {
    const [first, second] = both.src.storages.syncStorages().map((s) => s.id) as [string, string];
    const fromSecret = (await both.sessions()).filter((r) => r.project_cwd === PRIVATE).map((r) => r.id);
    expect(fromSecret.length).toBeGreaterThan(0);

    const forgot = both.enter().scheduler.forgetMachine(work.id, first);
    if (!forgot.ok) throw new Error(forgot.error);
    await forgot.done;
    await both.pull();

    expect(both.src.storages.loadSyncPrefs(first).forgotten).toEqual([work.id]);
    expect(both.src.storages.loadSyncPrefs(second).forgotten).toEqual([]);
    expect(existsSync(join(both.mirrorOf(first), work.id))).toBe(false);
    expect((await both.sessions()).map((r) => r.id)).toEqual(fromSecret);

    both.enter().scheduler.unforgetMachine(work.id, first);
    await both.pull();
    const again = await both.sessions();
    expect(again.some((r) => r.project_cwd === PUBLIC)).toBe(true);
    expect(again).toEqual(await work.sessions(again.map((r) => String(r.id))));
  });

  it('a removed storage keeps its downloads until they are deleted, and the other one is not touched', async () => {
    const { scheduler, storages } = both.enter();
    const [first, second] = storages.syncStorages().map((s) => s.id) as [string, string];
    const all = (await both.sessions()).map((r) => r.id);

    expect(await scheduler.removeStorage(second, { deleteDownloaded: false })).toEqual({ ok: true });
    await both.pull();
    expect((await both.sessions()).map((r) => r.id)).toEqual(all);
    expect(storages.keptMirrors().map((k) => k.id)).toEqual([second]);

    const kept = filesUnder(both.mirrorOf(first));
    expect(await scheduler.deleteDownloadedData(second)).toEqual({ ok: true });
    await both.reindex();
    const left = await both.sessions();
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((r) => r.project_cwd === PUBLIC)).toBe(true);
    expect(filesUnder(both.mirrorOf(first))).toEqual(kept);
    expect(storages.keptMirrors()).toEqual([]);
  });

  it('a project switched to no storage keeps its uploads until a purge, which leaves the other storage alone', async () => {
    const before = uploadedPaths(secret, work.id);
    work.assign(PRIVATE, null);
    await work.push();
    await work.push();
    expect(uploadedPaths(secret, work.id)).toEqual(before);
    expect(work.status(workSecret)).toMatchObject({ uploaded: [PRIVATE], leaving: [], moved: [] });

    const inOpen = uploadedPaths(open, work.id);
    const uploads = segmentUploads(open);
    expect(await work.enter().scheduler.purgeNow(workSecret)).toMatchObject({ ok: true });
    await work.push();
    expect([...secret.fake.objects.keys()].filter((k) => k.includes(work.id))).toEqual([]);
    expect(uploadedPaths(open, work.id)).toEqual(inOpen);
    expect(segmentUploads(open)).toBe(uploads);
    expect(work.src.storages.projectStorages()).toEqual(new Map([[PUBLIC, workOpen]]));
  });
});
