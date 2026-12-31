import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { SyncResponse, SyncStorage, SyncStorageCreatedResponse } from '@claudescope/shared';
import { startFakeS3, type FakeS3 } from './fake-s3.js';
import { hold, until } from './helpers.js';
import { mirrorRoot, rows, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';
import { floorKdf, uploadHarness, writes } from './sync-upload-fixture.js';

const PASSPHRASE = `storages passphrase ${randomBytes(6).toString('hex')}`;
const SECRET_ENV = 'CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY';

const h = await uploadHarness({ prefix: 'claudescope-sync-storages-', passphrase: PASSPHRASE });

const Fastify = (await import('fastify')).default;
const { registerRoutes } = await import('../src/routes/index.js');
const { isReindexInFlight, reindex } = await import('../src/data/indexing/index.js');
const { requestPass } = await import('../src/indexer-lifecycle.js');
const { MIRROR_DIR, MIRRORS_DIR } = await import('../src/config.js');
const { mirrorDirOf } = await import('../src/mirror-dirs.js');
const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const format = await import('../src/sync/format.js');
const { LEGACY_STATUS_PATH, statusPath, writeStatus } = await import('../src/sync/status.js');
const scheduler = await import('../src/sync/scheduler.js');

let logText = '';
const app = Fastify({
  logger: {
    level: 'debug',
    stream: new Writable({
      write(chunk, _enc, done) {
        logText += String(chunk);
        done();
      },
    }),
  },
});
await registerRoutes(app);
await app.ready();

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const bodies: string[] = [];
const fakes: FakeS3[] = [];
let bucketCount = 0;

async function call(method: Method, url: string, payload?: object) {
  const res = await app.inject({ method, url: `/api/sync${url}`, ...(payload ? { payload } : {}) });
  bodies.push(res.body);
  return res;
}

async function outcomeOf(res: ReturnType<typeof call>): Promise<[number, unknown]> {
  const r = await res;
  return [r.statusCode, r.json()];
}

const getSync = async (): Promise<SyncResponse> => (await call('GET', '')).json() as SyncResponse;
const storage = (sync: SyncResponse, id: string): SyncStorage => {
  const found = sync.storages.find((s) => s.id === id);
  if (!found) throw new Error(`no storage ${id}`);
  return found;
};

async function newFake(): Promise<FakeS3> {
  const n = ++bucketCount;
  const fake = await startFakeS3({
    bucket: `storages-${n}`,
    accessKeyId: `PLANTEDKEYID${n}`,
    secretAccessKey: `plantedSecret${n}x${randomBytes(8).toString('hex')}`,
  });
  fakes.push(fake);
  return fake;
}

const connection = ({ endpoint, region, bucket, accessKeyId }: FakeS3) => ({ endpoint, region, bucket, accessKeyId });

async function add(fake: FakeS3, extra: object = {}): Promise<string> {
  const res = await call('POST', '/storages', { ...connection(fake), ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as SyncStorageCreatedResponse).created;
}

/** A storage with its secret and keys, so that it can push and pull. */
async function addReady(extra: object = {}): Promise<{ id: string; fake: FakeS3 }> {
  const fake = await newFake();
  const id = await add(fake, extra);
  expect((await call('PUT', `/storages/${id}/credentials`, { secretAccessKey: fake.secretAccessKey })).statusCode).toBe(200);
  await openKeys(fake);
  return { id, fake };
}

async function openKeys(fake: FakeS3): Promise<void> {
  const init = await format.initBucket(h.clientFor(fake), PASSPHRASE, { kdf: floorKdf() });
  if (init.status !== 'created') throw new Error('bucket already initialised');
  config.saveKeys(fake, init.keys, init.params);
}

const assign = (cwd: string, to: string | null) => call('PUT', '/projects', { cwd, storage: to });

async function mirrored(id: string): Promise<{ machineId: string; sessionId: string }> {
  const [machineId, sessionId] = [randomUUID(), randomUUID()];
  writeMirrorMachine(mirrorDirOf(id), machineId);
  writeAgentSession('claude-code', mirrorRoot(mirrorDirOf(id), machineId, 'claude-code'), {
    sessionId,
    cwd: `/tmp/storages-mirror-${machineId.slice(0, 8)}`,
  });
  await requestPass();
  return { machineId, sessionId };
}

const sessionsOf = async (machineId: string) =>
  (await rows(`SELECT id FROM sessions WHERE machine_id = '${machineId}'`)).map((r) => String(r.id));

const stateFiles = (): string[] =>
  existsSync(config.SYNC_STATE_DIR)
    ? readdirSync(config.SYNC_STATE_DIR, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
    : [];

const NO_CONNECTION = {
  syncEndpoint: null,
  syncRegion: null,
  syncBucket: null,
  syncAccessKeyId: null,
  syncCaFile: null,
  syncDownload: null,
};

function clearEnv(): void {
  for (const def of settings.SETTING_DEFS) if (def.key.startsWith('sync') && def.envVar) delete process.env[def.envVar];
  delete process.env[SECRET_ENV];
}

beforeEach(() => {
  scheduler.resetSyncSchedulerForTests();
  clearEnv();
  process.env.CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS = '0';
  process.env.CLAUDESCOPE_SYNC_PULL_INTERVAL_MS = '0';
  for (const dir of [config.SYNC_STATE_DIR, MIRROR_DIR, MIRRORS_DIR]) rmSync(dir, { recursive: true, force: true });
  settings.saveSettings(NO_CONNECTION);
  scheduler.startSyncScheduler(app.log);
});

afterEach(async () => {
  scheduler.stopSyncScheduler();
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

afterAll(async () => {
  clearEnv();
  await app.close();
});

describe('adding and changing storages', () => {
  it('adds several, each with download off, and the first one in the settings', async () => {
    const [a, b] = [await newFake(), await newFake()];
    expect(await getSync()).toMatchObject({ storages: [], kept: [], projects: [], moves: [] });

    const first = await add(a);
    const second = await add(b, { name: 'Home NAS' });
    expect(first).toBe('default');
    expect(second).not.toBe(first);
    expect((await getSync()).storages).toMatchObject([
      { id: first, name: a.bucket, ...connection(a), download: false, secretSet: false, keysSet: false, envFields: [] },
      { id: second, name: 'Home NAS', ...connection(b), download: false, secretSet: false, keysSet: false, envFields: [] },
    ]);
    expect(settings.syncBucket()).toBe(a.bucket);
  });

  it('answers 400 with the fields that are wrong, and saves nothing', async () => {
    const id = await add(await newFake());
    const before = await getSync();
    const bad = {
      name: 'a\nb',
      endpoint: 'https://s3.example.com/bucket',
      bucket: 'Not A Bucket',
      accessKeyId: 7,
      caFile: join(h.box.work, 'missing.crt'),
      download: 'yes',
    };
    for (const res of [await call('POST', '/storages', bad), await call('PUT', `/storages/${id}`, bad)]) {
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: string; fields: Record<string, string> };
      expect(body.error).toBe('invalid-storage');
      expect(Object.keys(body.fields).sort()).toEqual(Object.keys(bad).sort());
    }
    expect(await outcomeOf(call('POST', '/storages', []))).toEqual([400, { error: 'invalid-body' }]);
    expect(await getSync()).toEqual(before);
  });

  it('answers 409 for a bucket that another storage has', async () => {
    const [a, b] = [await newFake(), await newFake()];
    await add(a);
    const second = await add(b);
    const taken = [409, { error: 'duplicate-storage' }];
    expect(await outcomeOf(call('POST', '/storages', { ...connection(a), endpoint: `${a.endpoint}/` }))).toEqual(taken);
    expect(await outcomeOf(call('PUT', `/storages/${second}`, connection(a)))).toEqual(taken);
    expect((await getSync()).storages).toMatchObject([connection(a), connection(b)]);
  });

  it('changes only the fields that are sent', async () => {
    await add(await newFake());
    const fake = await newFake();
    const id = await add(fake, { name: 'NAS' });
    const res = await call('PUT', `/storages/${id}`, { download: true });
    expect(res.statusCode).toBe(200);
    const now = storage(res.json() as SyncResponse, id);
    expect(now).toMatchObject({ name: 'NAS', ...connection(fake), download: true });
    expect(storage(await getSync(), 'default').download).toBe(false);
  });
});

describe('an unknown storage', () => {
  it('is 404 on every route, and the routes without an id are gone', async () => {
    await add(await newFake());
    const machine = randomUUID();
    const routes: [Method, string, object?][] = [
      ['PUT', '', { name: 'x' }],
      ['DELETE', '', { deleteDownloaded: true }],
      ['POST', '/push'],
      ['POST', '/pull'],
      ['PUT', '/credentials', { secretAccessKey: 'x' }],
      ['POST', '/passphrase', { passphrase: 'x' }],
      ['POST', '/uploads/purge'],
      ['POST', '/mirror/delete'],
      ['POST', `/machines/${machine}/forget`],
      ['DELETE', `/machines/${machine}/forget`],
    ];
    for (const id of ['deadbeef', '..%2F..%2Fetc', '__proto__']) {
      for (const [method, path, body] of routes) {
        const got = await outcomeOf(call(method, `/storages/${id}${path}`, body));
        expect(got, `${method} ${id}${path}`).toEqual([404, { error: 'unknown-storage' }]);
      }
    }
    expect(await outcomeOf(assign('/p', 'deadbeef'))).toEqual([404, { error: 'unknown-storage' }]);
    expect((await getSync()).projects).toEqual([]);

    for (const [method, path, body] of routes.slice(4)) {
      const res = await call(method, path, body);
      expect(res.statusCode, `${method} ${path}`).toBe(404);
      expect(res.json()).not.toEqual({ error: 'unknown-storage' });
    }
  });
});

describe('what each storage has of its own', () => {
  it('status, error, credentials, keys and forgotten machines', async () => {
    const [a, b] = [await addReady({ download: true }), await addReady({ download: true })];
    const [p, q, none] = [h.newClaudeProject('own-a'), h.newClaudeProject('own-b'), h.newClaudeProject('own-none')];
    await reindex();
    expect((await assign(p.cwd, a.id)).statusCode).toBe(200);
    expect(((await assign(q.cwd, b.id)).json() as SyncResponse).projects).toEqual([
      { cwd: p.cwd, storage: a.id },
      { cwd: q.cwd, storage: b.id },
    ]);

    b.fake.failNext({ status: 403, code: 'AccessDenied' });
    expect((await call('POST', '/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    let sync = await getSync();
    expect(storage(sync, a.id).status).toMatchObject({ lastPush: { outcome: 'pushed' }, uploaded: [p.cwd] });
    expect(storage(sync, a.id).status.lastPushError).toBeUndefined();
    expect(storage(sync, b.id).status).toMatchObject({ lastPushError: { code: 's3', s3Code: 'AccessDenied' }, uploaded: [] });
    expect(storage(sync, b.id).status.lastPush).toBeUndefined();

    const requests = a.fake.requests.length;
    expect((await call('POST', `/storages/${b.id}/push`)).statusCode).toBe(202);
    await scheduler.pushStorage(b.id);
    expect(a.fake.requests).toHaveLength(requests);
    sync = await getSync();
    expect(storage(sync, b.id).status).toMatchObject({ lastPush: { outcome: 'pushed' }, uploaded: [q.cwd] });
    expect(sync.projects.map((r) => r.cwd)).not.toContain(none.cwd);

    const machine = randomUUID();
    const forgot = (await call('POST', `/storages/${b.id}/machines/${machine}/forget`)).json() as SyncResponse;
    expect(storage(forgot, b.id).forgotten).toEqual([{ id: machine }]);
    expect(storage(forgot, a.id).forgotten).toEqual([]);

    const cleared = await call('PUT', `/storages/${b.id}/credentials`, { secretAccessKey: null });
    expect(storage(cleared.json() as SyncResponse, b.id)).toMatchObject({ secretSet: false, missing: ['secretAccessKey'] });
    expect(storage(cleared.json() as SyncResponse, a.id)).toMatchObject({ secretSet: true, missing: [] });
    expect((await call('POST', '/push')).statusCode).toBe(202);
    await scheduler.pushNow();
  });

  it('downloads that are deleted without the ones of another storage', async () => {
    const [a, b] = [await addReady(), await addReady()];
    const [fromA, fromB] = [await mirrored(a.id), await mirrored(b.id)];
    expect(await sessionsOf(fromB.machineId)).toEqual([fromB.sessionId]);

    expect((await call('POST', `/storages/${b.id}/mirror/delete`)).statusCode).toBe(200);
    await requestPass();
    expect(existsSync(mirrorDirOf(b.id))).toBe(false);
    expect(await sessionsOf(fromB.machineId)).toEqual([]);
    expect(await sessionsOf(fromA.machineId)).toEqual([fromA.sessionId]);
  });
});

describe('a push error of a storage without projects', () => {
  const pushError = async (id: string) => storage(await getSync(), id).status.lastPushError;

  /** Runs exactly one push, as a second one could hide what the first one did. */
  async function pushBy(route: string, id: string): Promise<void> {
    expect((await call('POST', route)).statusCode).toBe(202);
    await until(() => !scheduler.getSyncStatus(id).running.push);
  }

  /** A storage that was pushed before its secret and keys were set. */
  async function addPushedTooEarly(): Promise<{ id: string; fake: FakeS3; ready: FakeS3 }> {
    // The route refuses a push while no storage is ready.
    const { fake: ready } = await addReady();
    const fake = await newFake();
    const id = await add(fake);
    await pushBy('/push', id);
    expect(await pushError(id)).toMatchObject({ code: 'not-configured' });
    expect(fake.requests).toEqual([]);
    await call('PUT', `/storages/${id}/credentials`, { secretAccessKey: fake.secretAccessKey });
    await openKeys(fake);
    return { id, fake, ready };
  }

  const nextMillisecond = (at: string) => until(() => Date.now() > Date.parse(at));

  it.each(['all storages', 'the storage'])('goes with a push of %s after the setup, which uploads nothing', async (what) => {
    h.newClaudeProject('assigned-to-none');
    await reindex();
    const { id, fake, ready } = await addPushedTooEarly();
    const route = what === 'all storages' ? '/push' : `/storages/${id}/push`;
    const objects = [...fake.objects.keys()];
    const [asked, askedReady] = [fake.requests.length, ready.requests.length];

    await pushBy(route, id);

    const { status } = storage(await getSync(), id);
    expect(status).not.toHaveProperty('lastPushError');
    expect(status.uploaded).toEqual([]);
    expect([...fake.objects.keys()]).toEqual(objects);
    expect(writes(fake.requests.slice(asked))).toEqual([]);

    const answered = fake.requests.length;
    await pushBy(route, id);
    expect(fake.requests, 'requests without an error to clear').toHaveLength(answered);
    expect(ready.requests, 'requests to the storage that never had an error').toHaveLength(askedReady);
  });

  it.each(['network', 'passphrase-needed'] as const)('goes when it is an old %s error', async (code) => {
    const { id, fake } = await addReady();
    const lastPushError = { code, message: 'old', at: '2026-12-05T10:00:00.000Z' };
    writeStatus(config.targetHash(fake), { bucketBytes: 0, uploaded: [], leaving: [], moved: [], lastPushError });
    expect(await pushError(id)).toMatchObject({ code });

    await pushBy(`/storages/${id}/push`, id);

    expect(await pushError(id)).toBeUndefined();
  });

  it('is replaced by a network error while the storage cannot be reached', async () => {
    const { id, fake } = await addPushedTooEarly();
    fakes.splice(fakes.indexOf(fake), 1);
    await fake.close();

    await pushBy(`/storages/${id}/push`, id);
    const first = await pushError(id);
    expect(first).toMatchObject({ code: 'network' });

    await nextMillisecond(first!.at);
    await pushBy(`/storages/${id}/push`, id);
    const second = await pushError(id);
    expect(second).toMatchObject({ code: 'network' });
    expect(Date.parse(second!.at)).toBeGreaterThan(Date.parse(first!.at));
  });

  it('stays after its project is assigned to none, until the storage answers again', async () => {
    const { id, fake } = await addReady();
    const p = h.newClaudeProject('unassigned-in-an-outage');
    await reindex();
    await assign(p.cwd, id);
    const objects = [...fake.objects.keys()];
    fake.onRequest = () => {
      throw new Error('the server is down');
    };
    await pushBy(`/storages/${id}/push`, id);
    const first = await pushError(id);
    expect(first).toMatchObject({ code: 's3', httpStatus: 500 });
    await assign(p.cwd, null);

    await nextMillisecond(first!.at);
    await pushBy(`/storages/${id}/push`, id);
    const second = await pushError(id);
    expect(second).toMatchObject({ code: 's3', httpStatus: 500 });
    expect(Date.parse(second!.at)).toBeGreaterThan(Date.parse(first!.at));

    fake.onRequest = undefined;
    await pushBy(`/storages/${id}/push`, id);
    expect(await pushError(id)).toBeUndefined();
    expect([...fake.objects.keys()]).toEqual(objects);
  });
});

describe('removing a storage', () => {
  it('asks for the choice about the downloads', async () => {
    const id = await add(await newFake());
    for (const body of [undefined, {}, { deleteDownloaded: 'yes' }, { deleteDownloaded: null }]) {
      expect(await outcomeOf(call('DELETE', `/storages/${id}`, body))).toEqual([400, { error: 'invalid-body' }]);
    }
    expect((await getSync()).storages).toHaveLength(1);
  });

  it('forgets its secret, keys, status and projects, keeps the bucket, and leaves other storages alone', async () => {
    for (const removed of ['first', 'second'] as const) {
      const [a, b] = [await addReady(), await addReady()];
      const [gone, stays] = removed === 'first' ? [a, b] : [b, a];
      const [p, q] = [h.newClaudeProject('removed'), h.newClaudeProject('stays')];
      await reindex();
      await assign(p.cwd, gone.id);
      await assign(q.cwd, stays.id);
      await scheduler.pushNow();
      const uploaded = [...gone.fake.objects.keys()];
      expect(uploaded).toContain(format.manifestKey(h.machineId));

      const res = await call('DELETE', `/storages/${gone.id}`, { deleteDownloaded: true });
      expect(res.statusCode, removed).toBe(200);
      const sync = res.json() as SyncResponse;
      expect(sync.storages.map((s) => s.id)).toEqual([stays.id]);
      expect(sync.projects).toEqual([{ cwd: q.cwd, storage: stays.id }]);
      expect(sync.kept).toEqual([]);
      expect(sync.storages[0]).toMatchObject({ missing: [], status: { lastPush: { outcome: 'pushed' } } });
      expect([...gone.fake.objects.keys()]).toEqual(uploaded);
      expect(config.secretAccessKey(gone.id)).toBeNull();
      expect(config.loadKeys(gone.fake)).toBeNull();
      for (const name of stateFiles()) {
        expect(readFileSync(join(config.SYNC_STATE_DIR, name), 'utf8'), name).not.toContain(gone.fake.secretAccessKey);
      }
      expect(existsSync(statusPath(config.targetHash(gone.fake)))).toBe(false);

      const requests = gone.fake.requests.length;
      await scheduler.pushNow();
      expect(gone.fake.requests).toHaveLength(requests);
      await call('DELETE', `/storages/${stays.id}`, { deleteDownloaded: true });
    }
  });

  it('keeps the downloads when asked, until they are deleted by their id', async () => {
    const [a, b] = [await addReady({ name: 'One' }), await addReady({ name: 'Two' })];
    for (const { id, name } of [
      { id: a.id, name: 'One' },
      { id: b.id, name: 'Two' },
    ]) {
      const { machineId, sessionId } = await mirrored(id);
      const removed = await call('DELETE', `/storages/${id}`, { deleteDownloaded: false });
      expect(removed.statusCode).toBe(200);
      expect((removed.json() as SyncResponse).kept).toEqual([{ id, name }]);
      await requestPass();
      expect(await sessionsOf(machineId)).toEqual([sessionId]);
      expect(await outcomeOf(call('POST', `/storages/${id}/pull`))).toEqual([404, { error: 'unknown-storage' }]);

      const deleted = await call('POST', `/storages/${id}/mirror/delete`);
      expect(deleted.statusCode).toBe(200);
      expect((deleted.json() as SyncResponse).kept).toEqual([]);
      expect(existsSync(mirrorDirOf(id))).toBe(false);
      await requestPass();
      expect(await sessionsOf(machineId)).toEqual([]);
      expect((await call('POST', `/storages/${id}/mirror/delete`)).statusCode).toBe(404);
    }
  });

  it('deletes the downloads when asked, also with download on', async () => {
    await addReady();
    const { id } = await addReady({ download: true });
    const { machineId } = await mirrored(id);
    const res = await call('DELETE', `/storages/${id}`, { deleteDownloaded: true });
    expect(res.statusCode).toBe(200);
    expect((res.json() as SyncResponse).kept).toEqual([]);
    expect(existsSync(mirrorDirOf(id))).toBe(false);
    await requestPass();
    expect(await sessionsOf(machineId)).toEqual([]);
  });

  it('lists nothing as kept when nothing was downloaded', async () => {
    const { id } = await addReady();
    const res = await call('DELETE', `/storages/${id}`, { deleteDownloaded: false });
    expect((res.json() as SyncResponse).kept).toEqual([]);
  });

  it('never gives the kept downloads of the first storage to a new one', async () => {
    const { id } = await addReady({ name: 'Old' });
    const { machineId, sessionId } = await mirrored(id);
    await call('DELETE', `/storages/${id}`, { deleteDownloaded: false });

    const next = await add(await newFake(), { name: 'New' });
    const sync = await getSync();
    expect(sync.kept).toEqual([{ id, name: 'Old' }]);
    expect(sync.storages.map((s) => s.id)).toEqual([next]);
    expect(next).not.toBe(id);

    expect((await call('POST', `/storages/${id}/mirror/delete`)).statusCode).toBe(200);
    await requestPass();
    expect(await sessionsOf(machineId)).not.toContain(sessionId);
    expect((await getSync()).storages.map((s) => s.id)).toEqual([next]);
  });

  it('is refused while an environment variable sets it, and possible for the others', async () => {
    const [a, b] = [await newFake(), await newFake()];
    process.env.CLAUDESCOPE_SYNC_BUCKET = a.bucket;
    process.env.CLAUDESCOPE_SYNC_ENDPOINT = a.endpoint;
    process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = a.accessKeyId;
    process.env[SECRET_ENV] = a.secretAccessKey;
    const second = await add(b);
    const before = storage(await getSync(), 'default');
    expect(before).toMatchObject({ envFields: ['endpoint', 'bucket', 'accessKeyId'], secretSet: true, secretFromEnv: true });

    for (const deleteDownloaded of [true, false]) {
      expect(await outcomeOf(call('DELETE', '/storages/default', { deleteDownloaded }))).toEqual([
        409,
        { error: 'storage-from-env' },
      ]);
    }
    expect(storage(await getSync(), 'default')).toEqual(before);
    expect((await call('PUT', '/storages/default', { bucket: 'changed-bucket' })).statusCode).toBe(200);
    expect(storage(await getSync(), 'default').bucket).toBe(a.bucket);
    expect((await call('DELETE', `/storages/${second}`, { deleteDownloaded: true })).statusCode).toBe(200);
  });

  it('during a push leaves no secret, keys or status behind when the push ends', async () => {
    const { id, fake } = await addReady();
    const p = h.newClaudeProject('removed-mid-push');
    await reindex();
    await assign(p.cwd, id);
    const gate = hold(fake, (r) => r.method === 'PUT');
    const pushing = scheduler.pushStorage(id);
    await until(gate.held);
    const removing = call('DELETE', `/storages/${id}`, { deleteDownloaded: true });
    await until(() => scheduler.getSyncStatus(id).running.push === false);
    gate.release();
    expect((await removing).statusCode).toBe(200);
    await pushing;

    expect(config.secretAccessKey(id)).toBeNull();
    expect(config.loadKeys(fake)).toBeNull();
    expect(existsSync(statusPath(config.targetHash(fake)))).toBe(false);
    expect(await getSync()).toMatchObject({ storages: [], kept: [], projects: [] });
  });
});

describe('removing a storage whose server never answers', () => {
  const PROMPT_MS = 15_000;

  it.each(['push', 'pull'] as const)('during a %s returns at once, and nothing of the run is recorded later', async (run) => {
    const { id, fake } = await addReady({ download: true });
    const p = h.newClaudeProject('never-answers');
    await reindex();
    await assign(p.cwd, id);
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    let asked = false;
    fake.onRequest = () => {
      asked = true;
      return answered;
    };
    const running = run === 'push' ? scheduler.pushStorage(id) : scheduler.pullStorage(id);
    await until(() => asked);

    const removed = await Promise.race([
      call('DELETE', `/storages/${id}`, { deleteDownloaded: false }),
      new Promise<null>((r) => setTimeout(() => r(null), PROMPT_MS).unref()),
    ]);

    expect(removed?.statusCode, 'the answer to the removal').toBe(200);
    expect(removed!.json()).toMatchObject({ storages: [], kept: [], projects: [] });
    expect(config.secretAccessKey(id)).toBeNull();
    expect(config.loadKeys(fake)).toBeNull();
    const encKey = h.keys.encKey.toString('base64');
    for (const name of stateFiles()) {
      expect(name).not.toMatch(/^(credentials|keys)/);
      const text = readFileSync(join(config.SYNC_STATE_DIR, name), 'utf8');
      for (const secret of [fake.secretAccessKey, encKey]) expect(text, name).not.toContain(secret);
    }

    // On the same bucket again, so that what the run records would count for the new storage.
    expect(await add(fake)).toBe(id);
    const fresh = storage(await getSync(), id);
    const files = stateFiles();
    const writes = fake.requests.filter((r) => r.method !== 'GET').length;
    answer();
    await running;
    expect(storage(await getSync(), id)).toEqual(fresh);
    expect(fresh.status).toMatchObject({ uploaded: [], bucketBytes: 0, running: { push: false, pull: false } });
    expect(fresh.status).not.toHaveProperty('lastPushError');
    expect(fresh.status).not.toHaveProperty('lastPullError');
    expect(stateFiles()).toEqual(files);
    expect(fake.requests.filter((r) => r.method !== 'GET')).toHaveLength(writes);
    expect(existsSync(mirrorDirOf(id))).toBe(false);
  });
});

describe('an old status.json', () => {
  it('goes with the first storage when it is of the same bucket, and stays when it is of another', async () => {
    const at = '2026-12-05T10:00:00.000Z';
    const lastPushError = { code: 'network', message: 'old', at };
    for (const same of [true, false]) {
      const { id, fake } = await addReady();
      const other = await newFake();
      const old = { schema: 1, targetHash: config.targetHash(same ? fake : other), bucketBytes: 42, lastPushError };
      writeFileSync(LEGACY_STATUS_PATH, JSON.stringify(old));
      expect(storage(await getSync(), id).status.bucketBytes).toBe(same ? 42 : 0);

      expect((await call('DELETE', `/storages/${id}`, { deleteDownloaded: true })).statusCode).toBe(200);
      expect(existsSync(LEGACY_STATUS_PATH)).toBe(!same);
      if (!same) expect(JSON.parse(readFileSync(LEGACY_STATUS_PATH, 'utf8'))).toEqual(old);

      const again = await add(fake);
      expect(storage(await getSync(), again).status).toEqual({
        running: { push: false, pull: false, purge: false },
        bucketBytes: 0,
        uploaded: [],
        leaving: [],
        moved: [],
      });
      await call('DELETE', `/storages/${again}`, { deleteDownloaded: true });
    }
  });
});

describe('downloads of a first storage that is no longer configured', () => {
  const byVariables = (fake: FakeS3): void => {
    process.env.CLAUDESCOPE_SYNC_ENDPOINT = fake.endpoint;
    process.env.CLAUDESCOPE_SYNC_BUCKET = fake.bucket;
    process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = fake.accessKeyId;
  };
  const setups: [string, (fake: FakeS3) => void, () => void][] = [
    [
      'settings',
      ({ endpoint, bucket, accessKeyId }) =>
        settings.saveSettings({ syncEndpoint: endpoint, syncBucket: bucket, syncAccessKeyId: accessKeyId }),
      () => settings.saveSettings(NO_CONNECTION),
    ],
    ['variables', byVariables, clearEnv],
  ];

  it.each(setups)('are kept when its %s are cleared, and can be deleted', async (_by, configure, clear) => {
    const fake = await newFake();
    configure(fake);
    const { machineId, sessionId } = await mirrored('default');
    expect(await getSync()).toMatchObject({ storages: [{ id: 'default' }], kept: [] });

    clear();
    expect(await getSync()).toMatchObject({ storages: [], kept: [{ id: 'default', name: expect.stringMatching(/\S/) }] });
    expect(await sessionsOf(machineId)).toEqual([sessionId]);
    configure(fake);
    expect((await getSync()).kept).toEqual([]);
    expect(existsSync(join(MIRROR_DIR, machineId))).toBe(true);
    clear();

    const deleted = await call('POST', '/storages/default/mirror/delete');
    expect(deleted.statusCode).toBe(200);
    expect((deleted.json() as SyncResponse).kept).toEqual([]);
    expect(existsSync(MIRROR_DIR)).toBe(false);
    await requestPass();
    expect(await sessionsOf(machineId)).toEqual([]);
  });

  it('are not listed when mirror/ is missing or empty', async () => {
    expect((await getSync()).kept).toEqual([]);
    mkdirSync(MIRROR_DIR, { recursive: true });
    expect((await getSync()).kept).toEqual([]);
    expect((await call('POST', '/storages/default/mirror/delete')).statusCode).toBe(404);
  });
});

describe('a storage added after the variables of the first one were unset', () => {
  it.each([
    ['nothing was downloaded', false],
    ['its downloads remain', true],
  ])('takes over no project, forgotten machine or secret of it when %s', async (_, downloaded) => {
    const old = await newFake();
    process.env.CLAUDESCOPE_SYNC_ENDPOINT = old.endpoint;
    process.env.CLAUDESCOPE_SYNC_REGION = old.region;
    process.env.CLAUDESCOPE_SYNC_BUCKET = old.bucket;
    process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = old.accessKeyId;
    await call('PUT', '/storages/default/credentials', { secretAccessKey: old.secretAccessKey });
    await openKeys(old);
    const p = h.newClaudeProject('chosen-for-the-first');
    await reindex();
    await assign(p.cwd, 'default');
    await call('POST', `/storages/default/machines/${randomUUID()}/forget`);
    await scheduler.pushNow();
    expect(storage(await getSync(), 'default').status.uploaded).toEqual([p.cwd]);
    if (downloaded) await mirrored('default');
    for (const name of Object.keys(process.env)) {
      if (/^CLAUDESCOPE_SYNC_(ENDPOINT|REGION|BUCKET|ACCESS_KEY_ID)$/.test(name)) delete process.env[name];
    }

    const fake = await newFake();
    const id = await add(fake);
    const sync = await getSync();
    expect(sync.projects).toEqual([]);
    expect(sync.moves).toEqual([]);
    expect(storage(sync, id)).toMatchObject({ bucket: fake.bucket, forgotten: [], secretSet: false, keysSet: false });
    await scheduler.pushNow();
    expect(fake.requests).toEqual([]);

    await call('PUT', `/storages/${id}/credentials`, { secretAccessKey: fake.secretAccessKey });
    await openKeys(fake);
    const before = [...fake.objects.keys()];
    expect((await call('POST', '/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    expect([...fake.objects.keys()]).toEqual(before);
    expect(storage(await getSync(), id).status.uploaded).toEqual([]);
  });
});

describe('a storage that comes to share the bucket of an earlier one', () => {
  async function shared(): Promise<{ first: FakeS3; second: string }> {
    await add(await newFake());
    const { id: second, fake } = await addReady({ download: true });
    process.env.CLAUDESCOPE_SYNC_ENDPOINT = fake.endpoint;
    process.env.CLAUDESCOPE_SYNC_BUCKET = fake.bucket;
    process.env.CLAUDESCOPE_SYNC_REGION = fake.region;
    process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = fake.accessKeyId;
    process.env[SECRET_ENV] = fake.secretAccessKey;
    return { first: fake, second };
  }

  it('does not run, and its failure is not reported for the earlier one', async () => {
    const { second } = await shared();
    const sync = await getSync();
    expect(storage(sync, 'default').missing).toEqual([]);
    expect(storage(sync, second).missing).toEqual(['ownBucket']);
    for (const run of ['push', 'pull']) {
      expect(await outcomeOf(call('POST', `/storages/${second}/${run}`))).toEqual([
        409,
        { error: 'not-configured', missing: ['ownBucket'] },
      ]);
    }

    await scheduler.pushNow();
    await scheduler.pullNow();
    const { status } = storage(await getSync(), 'default');
    expect({ push: status.lastPushError?.code, pull: status.lastPullError?.code }).toEqual({});
  });

  it('can be removed without taking the keys and the status of the earlier one', async () => {
    const { first, second } = await shared();
    writeStatus(config.targetHash(first), { bucketBytes: 5, uploaded: ['/p'], leaving: [], moved: [] });
    const res = await call('DELETE', `/storages/${second}`, { deleteDownloaded: true });
    expect(res.statusCode).toBe(200);
    expect(storage(res.json() as SyncResponse, 'default')).toMatchObject({
      keysSet: true,
      missing: [],
      status: { bucketBytes: 5, uploaded: ['/p'] },
    });
  });

  it('runs with the keys it has once the earlier one is removed', async () => {
    await add(await newFake());
    const { id: second, fake } = await addReady();
    settings.saveSettings({ syncEndpoint: fake.endpoint, syncBucket: fake.bucket });
    expect(storage(await getSync(), second).missing).toEqual(['ownBucket']);

    const res = await call('DELETE', '/storages/default', { deleteDownloaded: true });
    expect(res.statusCode).toBe(200);
    const sync = res.json() as SyncResponse;
    expect(sync.storages.map((s) => s.id)).toEqual([second]);
    expect(storage(sync, second)).toMatchObject({ secretSet: true, keysSet: true, missing: [] });

    // A pass that the removal started may already be past the directory of the new project.
    while (isReindexInFlight()) await reindex().catch(() => {});
    const p = h.newClaudeProject('later-one');
    await reindex();
    await assign(p.cwd, second);
    await scheduler.pushStorage(second);
    expect(storage(await getSync(), second).status).toMatchObject({ lastPush: { outcome: 'pushed' }, uploaded: [p.cwd] });
  });
});

describe('GET /api/sync moves', () => {
  it('lists the projects that sit in a storage and upload to another, by state', async () => {
    const [a, b] = [await newFake(), await newFake()];
    const [from, to] = [await add(a), await add(b)];
    const at = '2026-12-05T10:00:00.000Z';
    writeStatus(config.targetHash(a), {
      bucketBytes: 0,
      uploaded: ['/uploading', '/not-started', '/stays', '/off'],
      leaving: [{ cwd: '/uploading', filesLeft: 3, sharedFiles: 1 }],
      moved: [
        { cwd: '/deleting', unknownFiles: 0 },
        { cwd: '/done', at, unknownFiles: 2 },
        { cwd: '/off-later', at, unknownFiles: 0 },
      ],
    });
    for (const cwd of ['/uploading', '/not-started', '/deleting', '/done']) await assign(cwd, to);
    await assign('/stays', from);

    const { moves } = await getSync();
    expect(moves.sort((x, y) => (x.cwd < y.cwd ? -1 : 1))).toEqual([
      { cwd: '/deleting', from, to, state: 'deleting', unknownFiles: 0 },
      { cwd: '/done', from, to, state: 'done', unknownFiles: 2, at },
      { cwd: '/not-started', from, to, state: 'uploading' },
      { cwd: '/uploading', from, to, state: 'uploading', filesLeft: 3, sharedFiles: 1 },
    ]);
  });
});

describe('secrets of several storages', () => {
  it('are in no response, log line, or state file but their own', async () => {
    bodies.length = 0;
    logText = '';
    const [a, b] = [await addReady(), await addReady({ download: true })];
    const p = h.newClaudeProject('secret');
    await reindex();
    await assign(p.cwd, b.id);
    const secrets = [a.fake.secretAccessKey, b.fake.secretAccessKey, PASSPHRASE];
    const planted = `planted ${secrets.join(' ')}`;
    for (const run of [scheduler.pushStorage, scheduler.pullStorage]) {
      b.fake.failNext({ status: 403, code: 'AccessDenied', message: planted });
      await run(b.id);
    }
    b.fake.failNext({ status: 403, code: 'AccessDenied', message: planted });
    expect((await call('POST', `/storages/${b.id}/passphrase`, { passphrase: PASSPHRASE })).statusCode).toBe(502);
    b.fake.failNext({ status: 403, code: 'AccessDenied', message: planted });
    expect((await call('POST', `/storages/${b.id}/uploads/purge`)).statusCode).toBe(502);
    await call('PUT', `/storages/${b.id}/credentials`, { secretAccessKey: `${secrets[1]} x` });
    const sync = await getSync();
    expect(storage(sync, b.id).status).toMatchObject({ lastPushError: { code: 's3' }, lastPullError: { code: 's3' } });
    await call('DELETE', `/storages/${a.id}`, { deleteDownloaded: false });

    expect(logText).toContain('sync: purge failed');
    for (const leak of [...secrets, 'planted ']) {
      for (const body of bodies) expect(body).not.toContain(leak);
      expect(logText).not.toContain(leak);
      for (const name of stateFiles().filter((n) => n !== `credentials-${b.id}.json`)) {
        expect(readFileSync(join(config.SYNC_STATE_DIR, name), 'utf8'), name).not.toContain(leak);
      }
    }
  });
});
