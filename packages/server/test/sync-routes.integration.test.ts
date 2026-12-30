import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { SyncPurgeResponse, SyncResponse, SyncStorage } from '@claudescope/shared';
import { hold, sha256, until } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';
import { mirrorRoot, rows, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';
import { floorKdf, nextTurn, relTo, uploadHarness } from './sync-upload-fixture.js';
import type { SyncKeys } from '../src/sync/envelope.js';
import type { Manifest } from '../src/sync/format.js';

const PASSPHRASE = `routes passphrase ${randomBytes(6).toString('hex')}`;
const SECRET = `plantedSecret${randomBytes(8).toString('hex')}`;
const ACCESS_KEY_ID = `PLANTEDKEYID${randomBytes(4).toString('hex').toUpperCase()}`;
const RAW_S3_TEXT = 'raw-s3-text';

const h = await uploadHarness({ prefix: 'claudescope-sync-routes-', passphrase: PASSPHRASE });

const Fastify = (await import('fastify')).default;
const { registerRoutes } = await import('../src/routes/index.js');
const { isReindexInFlight, reindex } = await import('../src/data/indexing/index.js');
const { requestPass } = await import('../src/indexer-lifecycle.js');
const { MIRROR_DIR } = await import('../src/config.js');
const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const format = await import('../src/sync/format.js');
const { seal } = await import('../src/sync/envelope.js');
const { statusPath } = await import('../src/sync/status.js');
const scheduler = await import('../src/sync/scheduler.js');

const ENV = {
  endpoint: 'CLAUDESCOPE_SYNC_ENDPOINT',
  region: 'CLAUDESCOPE_SYNC_REGION',
  bucket: 'CLAUDESCOPE_SYNC_BUCKET',
  accessKeyId: 'CLAUDESCOPE_SYNC_ACCESS_KEY_ID',
  download: 'CLAUDESCOPE_SYNC_DOWNLOAD',
  pushInterval: 'CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS',
  pullInterval: 'CLAUDESCOPE_SYNC_PULL_INTERVAL_MS',
} as const;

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
  disableRequestLogging: true,
});
await registerRoutes(app);
await app.ready();

const STORAGE = '/api/sync/storages/default';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
interface Seen {
  method: Method;
  url: string;
  status: number;
  body: string;
}

const seen: Seen[] = [];
const fakes: FakeS3[] = [];
let bucketCount = 0;

async function call(method: Method, url: string, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    ...(typeof payload === 'string'
      ? { payload, headers: { 'content-type': 'application/json' } }
      : payload !== undefined
        ? { payload: payload as object }
        : {}),
  });
  seen.push({ method, url, status: res.statusCode, body: res.body });
  return res;
}

async function outcomeOf(res: ReturnType<typeof call>): Promise<[number, unknown]> {
  const r = await res;
  return [r.statusCode, r.json()];
}

const storageIn = (res: { json(): unknown }): SyncStorage => (res.json() as SyncResponse).storages[0]!;

async function connect(): Promise<FakeS3> {
  const fake = await startFakeS3({ bucket: `routes-${++bucketCount}`, accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET });
  fakes.push(fake);
  process.env[ENV.endpoint] = fake.endpoint;
  process.env[ENV.region] = fake.region;
  process.env[ENV.bucket] = fake.bucket;
  process.env[ENV.accessKeyId] = fake.accessKeyId;
  return fake;
}

async function seedBucket(fake: FakeS3) {
  const init = await format.initBucket(h.clientFor(fake), PASSPHRASE, { kdf: floorKdf() });
  if (init.status !== 'created') throw new Error('bucket already initialised');
  return init;
}

function seedMachine(fake: FakeS3, keys: SyncKeys): { id: string; sessionId: string } {
  const id = randomUUID();
  const sessionId = randomUUID();
  const root = join(h.box.work, 'remote', id);
  const path = writeAgentSession('claude-code', root, { sessionId, cwd: `/tmp/routes-remote-${id.slice(0, 8)}` });
  const data = readFileSync(path);
  const segId = format.newSegmentId();
  const put = (key: string, body: Buffer) => fake.objects.set(key, { body, etag: `"${sha256(body).slice(0, 32)}"` });
  put(format.segmentKey(id, segId), seal(keys.encKey, data, format.segmentAad(id, segId, 0)));
  const manifest: Manifest = {
    formatVersion: 1,
    minReaderVersion: 1,
    seq: 1,
    writtenAt: new Date().toISOString(),
    machine: { id, name: 'remote', installNonce: 'nonce', home: '/Users/remote' },
    projects: [],
    files: [
      {
        agent: 'claude-code',
        root: 'projects',
        relPath: relTo(root, path),
        size: data.length,
        mtimeMs: 1_765_000_000_000,
        sha256: sha256(data),
        segments: [{ id: segId, size: data.length, sha256: sha256(data) }],
      },
    ],
  };
  put(format.manifestKey(id), seal(keys.encKey, Buffer.from(JSON.stringify(manifest)), format.manifestAad(id)));
  return { id, sessionId };
}

const sessionsOf = async (machineId: string) =>
  (await rows(`SELECT id FROM sessions WHERE machine_id = '${machineId}'`)).map((r) => String(r.id));

beforeEach(() => {
  scheduler.resetSyncSchedulerForTests();
  for (const name of Object.values(ENV)) delete process.env[name];
  delete process.env[config.SYNC_SECRET_ENV_VAR];
  process.env[ENV.pushInterval] = '0';
  process.env[ENV.pullInterval] = '0';
  rmSync(config.SYNC_STATE_DIR, { recursive: true, force: true });
  rmSync(MIRROR_DIR, { recursive: true, force: true });
  scheduler.startSyncScheduler(app.log);
});

afterEach(async () => {
  scheduler.stopSyncScheduler();
  settings.saveSettings({ syncDownload: null });
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

afterAll(async () => {
  for (const name of Object.values(ENV)) delete process.env[name];
  delete process.env[config.SYNC_SECRET_ENV_VAR];
  await app.close();
});

describe('secret hygiene', () => {
  it('no response, error body, log line, or status file carries the secret, the passphrase, or the key bytes', async () => {
    const fake = await connect();
    await seedBucket(fake);
    process.env[ENV.download] = '1';

    expect((await call('PUT', `${STORAGE}/credentials`, { secretAccessKey: `${SECRET} tail` })).json()).toEqual({
      error: 'invalid-secret',
    });
    const saved = await call('PUT', `${STORAGE}/credentials`, { secretAccessKey: SECRET });
    expect(saved.statusCode).toBe(200);
    expect(storageIn(saved)).toMatchObject({ secretSet: true, keysSet: false, missing: ['passphrase'] });
    expect((await call('POST', `${STORAGE}/passphrase`, { passphrase: `${PASSPHRASE}!` })).json()).toEqual({
      error: 'wrong-passphrase',
    });
    const opened = await call('POST', `${STORAGE}/passphrase`, { passphrase: PASSPHRASE });
    expect(opened.statusCode).toBe(200);
    expect(storageIn(opened)).toMatchObject({ keysSet: true, missing: [] });

    const p = h.newClaudeProject('leak');
    await reindex();
    expect((await call('PUT', '/api/sync/projects', { cwd: p.cwd, storage: 'default' })).statusCode).toBe(200);
    expect((await call('POST', '/api/sync/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    appendFileSync(p.path, nextTurn(p));
    await reindex();
    fake.failNext({ status: 403, code: 'AccessDenied', message: `${RAW_S3_TEXT} ${SECRET} ${ACCESS_KEY_ID} ${PASSPHRASE}` });
    expect((await call('POST', '/api/sync/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();

    const { status } = storageIn(await call('GET', '/api/sync'));
    expect(status.lastPush?.outcome).toBe('pushed');
    expect(status.lastPushError).toMatchObject({ code: 's3', s3Code: 'AccessDenied', httpStatus: 403 });
    expect(status.lastPull?.outcome).toBe('done');

    expect((await call('PUT', '/api/sync/projects', { cwd: `${SECRET}\n`, storage: 'default' })).json()).toEqual({
      error: 'invalid-project',
    });
    expect((await call('PUT', '/api/sync/projects', { cwd: p.cwd, storage: SECRET })).json()).toEqual({
      error: 'unknown-storage',
    });
    expect((await call('POST', '/api/sync/storages', { endpoint: `https://u:${SECRET}@s3.example` })).statusCode).toBe(400);
    expect((await call('PUT', `${STORAGE}/credentials`, [SECRET])).json()).toEqual({ error: 'invalid-body' });
    expect((await call('POST', `${STORAGE}/passphrase`, 'null')).json()).toEqual({ error: 'invalid-body' });
    expect((await call('POST', `${STORAGE}/passphrase`, `{"passphrase":"${PASSPHRASE}"`)).statusCode).toBe(400);
    expect((await call('PUT', `${STORAGE}/credentials`, `{"secretAccessKey":"${SECRET}`)).statusCode).toBe(400);
    expect((await call('POST', `${STORAGE}/machines/${SECRET}/forget`)).json()).toEqual({ error: 'invalid-id' });
    expect((await call('DELETE', `${STORAGE}/machines/${SECRET}/forget`)).json()).toEqual({ error: 'invalid-id' });
    expect((await call('POST', `${STORAGE}/machines/${h.machineId}/forget`)).json()).toEqual({ error: 'local-machine' });
    expect((await call('POST', `${STORAGE}/mirror/delete`)).json()).toEqual({ error: 'download-forced-by-env' });
    expect((await call('GET', '/api/settings')).statusCode).toBe(200);

    const { keys } = config.loadKeys({ endpoint: fake.endpoint, bucket: fake.bucket })!;
    const keyText = [keys.encKey, keys.checkKey].flatMap((k) => [k.toString('base64'), k.toString('hex')]);
    const secrets = [SECRET, PASSPHRASE, RAW_S3_TEXT, ...keyText];
    const errors = seen.filter((r) => r.status >= 400);
    expect(errors.length).toBeGreaterThanOrEqual(13);
    for (const r of seen) {
      for (const leak of secrets) expect(r.body, `${r.method} ${r.url}`).not.toContain(leak);
    }
    for (const r of errors) {
      for (const leak of [ACCESS_KEY_ID, fake.endpoint]) expect(r.body, `${r.method} ${r.url}`).not.toContain(leak);
    }
    const statusFile = readFileSync(statusPath(config.targetHash(fake)), 'utf8');
    for (const leak of [...secrets, ACCESS_KEY_ID, fake.endpoint]) expect(statusFile).not.toContain(leak);
    expect(logText).toContain('sync: push failed');
    for (const leak of [...secrets, ACCESS_KEY_ID]) expect(logText).not.toContain(leak);
  });
});

describe('POST /api/sync/storages/:id/passphrase', () => {
  it('maps each setup outcome to its status code', async () => {
    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    const setup = (passphrase: string, create?: boolean) =>
      call('POST', `${STORAGE}/passphrase`, create === undefined ? { passphrase } : { passphrase, create });

    expect(await outcomeOf(setup(PASSPHRASE))).toEqual([409, { error: 'not-initialized' }]);
    const created = await setup(PASSPHRASE, true);
    expect(created.statusCode).toBe(201);
    expect(storageIn(created)).toMatchObject({ keysSet: true, missing: [] });
    expect((await setup(PASSPHRASE)).statusCode).toBe(200);
    expect(await outcomeOf(setup(`${PASSPHRASE}!`))).toEqual([400, { error: 'wrong-passphrase' }]);

    const gate = hold(fake, () => true);
    const first = setup(PASSPHRASE);
    await until(gate.held);
    expect(await outcomeOf(setup(PASSPHRASE))).toEqual([409, { error: 'busy' }]);
    gate.release();
    expect((await first).statusCode).toBe(200);

    fake.failNext({ status: 403, code: 'AccessDenied', message: `${RAW_S3_TEXT} ${fake.endpoint}` });
    const denied = await setup(PASSPHRASE);
    expect(denied.statusCode).toBe(502);
    expect(denied.json()).toEqual({
      error: 's3',
      syncError: { code: 's3', message: expect.any(String), at: expect.any(String), s3Code: 'AccessDenied', httpStatus: 403 },
    });
    expect(denied.body).not.toContain(RAW_S3_TEXT);
    expect(denied.body).not.toContain(fake.endpoint);

    rmSync(config.SYNC_STATE_DIR, { recursive: true, force: true });
    writeFileSync(config.SYNC_STATE_DIR, '');
    try {
      expect(await outcomeOf(setup(PASSPHRASE))).toEqual([500, { error: 'local-io' }]);
    } finally {
      rmSync(config.SYNC_STATE_DIR, { force: true });
    }
  });
});

describe('POST /api/sync/storages/:id/mirror/delete', () => {
  it('refuses while download is on, and with it off removes the mirror and its rows', async () => {
    await connect();
    const id = randomUUID();
    const sessionId = randomUUID();
    writeMirrorMachine(MIRROR_DIR, id);
    writeAgentSession('claude-code', mirrorRoot(MIRROR_DIR, id, 'claude-code'), { sessionId, cwd: '/tmp/routes-mirror' });
    await requestPass();
    expect(await sessionsOf(id)).toEqual([sessionId]);

    process.env[ENV.download] = '1';
    expect(await outcomeOf(call('POST', `${STORAGE}/mirror/delete`))).toEqual([409, { error: 'download-forced-by-env' }]);
    delete process.env[ENV.download];
    settings.saveSettings({ syncDownload: true });
    expect(await outcomeOf(call('POST', `${STORAGE}/mirror/delete`))).toEqual([409, { error: 'download-on' }]);
    expect(existsSync(join(MIRROR_DIR, id))).toBe(true);

    settings.saveSettings({ syncDownload: false });
    const deleted = await call('POST', `${STORAGE}/mirror/delete`);
    expect(deleted.statusCode).toBe(200);
    expect((deleted.json() as SyncResponse).kept).toEqual([]);
    expect(existsSync(MIRROR_DIR)).toBe(false);
    await requestPass();
    expect(await sessionsOf(id)).toEqual([]);
  });
});

describe('forget and unforget', () => {
  it('forgets with 202, and after unforget a pull fetches the machine again', async () => {
    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    process.env[ENV.download] = '1';
    const { keys, params } = await seedBucket(fake);
    config.saveKeys({ endpoint: fake.endpoint, bucket: fake.bucket }, keys, params);
    const a = seedMachine(fake, keys);
    const dir = join(MIRROR_DIR, a.id);

    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();
    await requestPass();
    expect(existsSync(dir)).toBe(true);
    expect(await sessionsOf(a.id)).toEqual([a.sessionId]);

    const forgot = await call('POST', `${STORAGE}/machines/${a.id}/forget`);
    expect(forgot.statusCode).toBe(202);
    expect(storageIn(forgot).forgotten).toEqual([{ id: a.id, name: 'remote' }]);
    await until(() => !existsSync(dir));
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();
    expect(existsSync(dir)).toBe(false);

    const unforgot = await call('DELETE', `${STORAGE}/machines/${a.id}/forget`);
    expect(unforgot.statusCode).toBe(200);
    expect(storageIn(unforgot).forgotten).toEqual([]);
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();
    expect(existsSync(dir)).toBe(true);
    expect(scheduler.getSyncStatus().lastPull?.machines).toEqual([{ machineId: a.id, status: 'updated' }]);
  });
});

describe('push and pull before setup', () => {
  it('answer 409 with what is missing, and pull with download off is download-off', async () => {
    const runs = ['/api/sync/push', '/api/sync/pull', `${STORAGE}/push`, `${STORAGE}/pull`];
    for (const url of runs.slice(0, 2)) expect(await outcomeOf(call('POST', url))).toEqual([409, { error: 'not-configured' }]);
    for (const url of runs.slice(2)) expect(await outcomeOf(call('POST', url))).toEqual([404, { error: 'unknown-storage' }]);

    process.env[ENV.accessKeyId] = ACCESS_KEY_ID;
    const missing = ['endpoint', 'bucket', 'secretAccessKey', 'passphrase'];
    for (const url of runs.slice(0, 2)) expect(await outcomeOf(call('POST', url))).toEqual([409, { error: 'not-configured' }]);
    for (const url of runs.slice(2)) {
      expect(await outcomeOf(call('POST', url))).toEqual([409, { error: 'not-configured', missing }]);
    }

    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    expect(await outcomeOf(call('POST', `${STORAGE}/push`))).toEqual([
      409,
      { error: 'not-configured', missing: ['passphrase'] },
    ]);
    const { keys, params } = await seedBucket(fake);
    config.saveKeys({ endpoint: fake.endpoint, bucket: fake.bucket }, keys, params);
    for (const url of ['/api/sync/push', `${STORAGE}/push`]) {
      expect(await outcomeOf(call('POST', url))).toEqual([202, { started: true }]);
      await scheduler.pushNow();
    }
    for (const url of ['/api/sync/pull', `${STORAGE}/pull`]) {
      expect(await outcomeOf(call('POST', url))).toEqual([409, { error: 'download-off' }]);
    }
  });
});

describe('POST /api/sync/storages/:id/uploads/purge', () => {
  async function readyBucket(): Promise<{ fake: FakeS3; keys: SyncKeys }> {
    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    const { keys, params } = await seedBucket(fake);
    config.saveKeys({ endpoint: fake.endpoint, bucket: fake.bucket }, keys, params);
    return { fake, keys };
  }

  const ownKeys = (fake: FakeS3): string[] =>
    [...fake.objects.keys()].filter((k) => k.startsWith(format.machinePrefix(h.machineId)));

  async function pushProject(label: string): Promise<Pick<SyncStorage['status'], 'lastPush' | 'lastPushError'>> {
    while (isReindexInFlight()) await reindex().catch(() => {});
    const p = h.newClaudeProject(label);
    await reindex();
    expect((await call('PUT', '/api/sync/projects', { cwd: p.cwd, storage: 'default' })).statusCode).toBe(200);
    await scheduler.pushNow();
    const { lastPush, lastPushError } = scheduler.getSyncStatus();
    return { lastPush, lastPushError };
  }

  it('switches every project off and deletes only this machine’s uploads', async () => {
    process.env[ENV.accessKeyId] = ACCESS_KEY_ID;
    expect(await outcomeOf(call('POST', `${STORAGE}/uploads/purge`))).toEqual([
      409,
      { error: 'not-configured', missing: ['endpoint', 'bucket', 'secretAccessKey', 'passphrase'] },
    ]);
    const { fake, keys } = await readyBucket();
    const other = seedMachine(fake, keys);
    expect(await pushProject('purge')).toMatchObject({ lastPush: { outcome: 'pushed' }, lastPushError: undefined });
    const before = ownKeys(fake);
    expect(before.length).toBeGreaterThanOrEqual(2);
    const others = [...fake.objects.keys()].filter((k) => !before.includes(k));

    const res = await call('POST', `${STORAGE}/uploads/purge`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as SyncPurgeResponse;
    expect(body.purged.objectsDeleted).toBe(before.length);
    expect(body.projects).toEqual([]);
    expect(body.storages[0]?.status.lastPush?.outcome).toBe('pushed');
    expect(ownKeys(fake)).toEqual([]);
    expect([...fake.objects.keys()].sort()).toEqual(others.sort());
    expect(others).toContain(format.manifestKey(other.id));

    await scheduler.pushNow();
    expect(ownKeys(fake)).toEqual([]);
  });

  it('holds a push requested during the purge until it ends, so no manifest is written back', async () => {
    const { fake } = await readyBucket();
    await pushProject('purge-race');
    const gate = hold(fake, (r) => r.method === 'DELETE');
    const purging = call('POST', `${STORAGE}/uploads/purge`);
    await until(gate.held);
    expect(scheduler.getSyncStatus().running.purge).toBe(true);
    expect(await outcomeOf(call('PUT', '/api/sync/projects', { cwd: '/tmp/routes-late', storage: 'default' }))).toEqual([409, { error: 'purge-running' }]);
    const joined = call('POST', `${STORAGE}/uploads/purge`);

    expect((await call('POST', '/api/sync/push')).statusCode).toBe(202);
    const pushed = scheduler.pushNow();
    gate.release();
    expect((await purging).statusCode).toBe(200);
    expect((await joined).statusCode).toBe(200);
    await pushed;

    expect(ownKeys(fake)).toEqual([]);
    expect(scheduler.getSyncStatus().lastPushError).toBeUndefined();
    expect(fake.requests.filter((r) => r.method === 'DELETE' && r.key === format.manifestKey(h.machineId))).toHaveLength(1);
  });

  it('keeps the projects off when cut short, and a second run finishes and clears the push error', async () => {
    const { fake } = await readyBucket();
    await pushProject('purge-partial');
    const manifest = format.manifestKey(h.machineId);
    fake.failNext({ status: 403, code: 'AccessDenied' }, (r) => r.method === 'DELETE' && r.key !== manifest);

    const failed = await call('POST', `${STORAGE}/uploads/purge`);
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: 's3', syncError: { code: 's3', s3Code: 'AccessDenied' } });
    expect(ownKeys(fake).length).toBeGreaterThan(0);
    expect(((await call('GET', '/api/sync')).json() as SyncResponse).projects).toEqual([]);

    await pushProject('purge-partial-again');
    expect(scheduler.getSyncStatus().lastPushError?.code).toBe('manifest-missing');

    const done = await call('POST', `${STORAGE}/uploads/purge`);
    expect(done.statusCode).toBe(200);
    expect(storageIn(done).status.lastPushError).toBeUndefined();
    expect(ownKeys(fake)).toEqual([]);
  });
});
