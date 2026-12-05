/**
 * Sync API edges, against the fake S3 in a sandboxed state dir: no response
 * body, log line, or `status.json` carries the planted S3 secret, the
 * passphrase, or the key bytes; each passphrase-setup outcome maps to its
 * status code; Delete downloaded data refuses while download is on and
 * removes the mirror and its rows with it off; Forget answers 202 and an
 * unforgotten machine is pulled again; push and pull answer 409 with what is
 * missing until sync is set up.
 *
 * The app is a bare Fastify around `registerRoutes`, logging to a buffer with
 * request logging off as in production; the scheduler logs to the same logger.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { SyncResponse } from '@claudescope/shared';
import { startFakeS3, type FakeRequest, type FakeS3 } from './fake-s3.js';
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
const { reindex } = await import('../src/data/index.js');
const { requestPass } = await import('../src/indexer-lifecycle.js');
const { MIRROR_DIR } = await import('../src/config.js');
const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const format = await import('../src/sync/format.js');
const { seal } = await import('../src/sync/envelope.js');
const { STATUS_PATH } = await import('../src/sync/status.js');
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

/** Send a request and keep its response for the leak checks. A string payload is sent raw as JSON. */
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await sleep(10);
  if (!cond()) throw new Error('condition never held');
}

/** Hold the first request matching `match` until `release()`. */
function hold(fake: FakeS3, match: (r: FakeRequest) => boolean): { held: () => boolean; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  fake.onRequest = (r) => {
    if (held || !match(r)) return;
    held = true;
    return gate;
  };
  return {
    held: () => held,
    release: () => {
      fake.onRequest = undefined;
      release();
    },
  };
}

/** A fresh empty bucket signed with the planted key id and secret, set as the sync target. */
async function connect(): Promise<FakeS3> {
  const fake = await startFakeS3({ bucket: `routes-${++bucketCount}`, accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET });
  fakes.push(fake);
  process.env[ENV.endpoint] = fake.endpoint;
  process.env[ENV.region] = fake.region;
  process.env[ENV.bucket] = fake.bucket;
  process.env[ENV.accessKeyId] = fake.accessKeyId;
  return fake;
}

/** Initialise `fake` with the passphrase at the scrypt floor; returns what setup would save. */
async function seedBucket(fake: FakeS3) {
  const init = await format.initBucket(h.clientFor(fake), PASSPHRASE, { kdf: floorKdf() });
  if (init.status !== 'created') throw new Error('bucket already initialised');
  return init;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Another machine's push: one Claude Code session, sealed straight into the fake's store. */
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
  it('no response, error body, log line, or status.json carries the secret, the passphrase, or the key bytes', async () => {
    const fake = await connect();
    await seedBucket(fake);
    process.env[ENV.download] = '1';

    expect((await call('PUT', '/api/sync/credentials', { secretAccessKey: `${SECRET} tail` })).json()).toEqual({
      error: 'invalid-secret',
    });
    const saved = await call('PUT', '/api/sync/credentials', { secretAccessKey: SECRET });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ secretSet: true, keysSet: false, missing: ['passphrase'] });
    expect((await call('POST', '/api/sync/passphrase', { passphrase: `${PASSPHRASE}!` })).json()).toEqual({
      error: 'wrong-passphrase',
    });
    const opened = await call('POST', '/api/sync/passphrase', { passphrase: PASSPHRASE });
    expect(opened.statusCode).toBe(200);
    expect(opened.json()).toMatchObject({ keysSet: true, missing: [] });

    const p = h.newClaudeProject('leak');
    await reindex();
    expect((await call('PUT', '/api/sync/projects', { projects: [p.cwd] })).statusCode).toBe(200);
    expect((await call('POST', '/api/sync/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    appendFileSync(p.path, nextTurn(p));
    await reindex();
    fake.failNext({ status: 403, code: 'AccessDenied', message: `${RAW_S3_TEXT} ${SECRET} ${ACCESS_KEY_ID} ${PASSPHRASE}` });
    expect((await call('POST', '/api/sync/push')).statusCode).toBe(202);
    await scheduler.pushNow();
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();

    const sync = (await call('GET', '/api/sync')).json() as SyncResponse;
    expect(sync.status.lastPush?.outcome).toBe('pushed');
    expect(sync.status.lastPushError).toMatchObject({ code: 's3', s3Code: 'AccessDenied', httpStatus: 403 });
    expect(sync.status.lastPull?.outcome).toBe('done');

    expect((await call('PUT', '/api/sync/projects', { projects: [SECRET, 3] })).statusCode).toBe(400);
    expect((await call('PUT', '/api/sync/credentials', [SECRET])).json()).toEqual({ error: 'invalid-body' });
    expect((await call('POST', '/api/sync/passphrase', 'null')).json()).toEqual({ error: 'invalid-body' });
    expect((await call('POST', '/api/sync/passphrase', `{"passphrase":"${PASSPHRASE}"`)).statusCode).toBe(400);
    expect((await call('PUT', '/api/sync/credentials', `{"secretAccessKey":"${SECRET}`)).statusCode).toBe(400);
    expect((await call('POST', `/api/sync/machines/${SECRET}/forget`)).json()).toEqual({ error: 'invalid-id' });
    expect((await call('DELETE', `/api/sync/machines/${SECRET}/forget`)).json()).toEqual({ error: 'invalid-id' });
    expect((await call('POST', `/api/sync/machines/${h.machineId}/forget`)).json()).toEqual({ error: 'local-machine' });
    expect((await call('POST', '/api/sync/mirror/delete')).json()).toEqual({ error: 'download-forced-by-env' });
    expect((await call('GET', '/api/settings')).statusCode).toBe(200);

    const { keys } = config.loadKeys({ endpoint: fake.endpoint, bucket: fake.bucket })!;
    const keyText = [keys.encKey, keys.checkKey].flatMap((k) => [k.toString('base64'), k.toString('hex')]);
    const secrets = [SECRET, PASSPHRASE, RAW_S3_TEXT, ...keyText];
    const errors = seen.filter((r) => r.status >= 400);
    expect(errors.length).toBeGreaterThanOrEqual(11);
    for (const r of seen) {
      for (const leak of secrets) expect(r.body, `${r.method} ${r.url}`).not.toContain(leak);
    }
    for (const r of errors) {
      for (const leak of [ACCESS_KEY_ID, fake.endpoint]) expect(r.body, `${r.method} ${r.url}`).not.toContain(leak);
    }
    const statusFile = readFileSync(STATUS_PATH, 'utf8');
    for (const leak of [...secrets, ACCESS_KEY_ID, fake.endpoint]) expect(statusFile).not.toContain(leak);
    expect(logText).toContain('sync: push failed');
    for (const leak of [...secrets, ACCESS_KEY_ID]) expect(logText).not.toContain(leak);
  });
});

describe('POST /api/sync/passphrase', () => {
  it('maps each setup outcome to its status code', async () => {
    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    const setup = (passphrase: string, create?: boolean) =>
      call('POST', '/api/sync/passphrase', create === undefined ? { passphrase } : { passphrase, create });

    expect(await outcomeOf(setup(PASSPHRASE))).toEqual([409, { error: 'not-initialized' }]);
    const created = await setup(PASSPHRASE, true);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ keysSet: true, missing: [] });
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

    // A file where the sync dir belongs fails the key write on every platform.
    rmSync(config.SYNC_STATE_DIR, { recursive: true, force: true });
    writeFileSync(config.SYNC_STATE_DIR, '');
    try {
      expect(await outcomeOf(setup(PASSPHRASE))).toEqual([500, { error: 'local-io' }]);
    } finally {
      rmSync(config.SYNC_STATE_DIR, { force: true });
    }
  });
});

describe('POST /api/sync/mirror/delete', () => {
  it('refuses while download is on, and with it off removes the mirror and its rows', async () => {
    const id = randomUUID();
    const sessionId = randomUUID();
    writeMirrorMachine(MIRROR_DIR, id);
    writeAgentSession('claude-code', mirrorRoot(MIRROR_DIR, id, 'claude-code'), { sessionId, cwd: '/tmp/routes-mirror' });
    await requestPass();
    expect(await sessionsOf(id)).toEqual([sessionId]);

    process.env[ENV.download] = '1';
    expect(await outcomeOf(call('POST', '/api/sync/mirror/delete'))).toEqual([409, { error: 'download-forced-by-env' }]);
    delete process.env[ENV.download];
    settings.saveSettings({ syncDownload: true });
    expect(await outcomeOf(call('POST', '/api/sync/mirror/delete'))).toEqual([409, { error: 'download-on' }]);
    expect(existsSync(join(MIRROR_DIR, id))).toBe(true);

    settings.saveSettings({ syncDownload: false });
    const deleted = await call('POST', '/api/sync/mirror/delete');
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ download: false });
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

    const forgot = await call('POST', `/api/sync/machines/${a.id}/forget`);
    expect(forgot.statusCode).toBe(202);
    expect((forgot.json() as SyncResponse).forgotten).toEqual([{ id: a.id, name: 'remote' }]);
    await until(() => !existsSync(dir));
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();
    expect(existsSync(dir)).toBe(false);

    const unforgot = await call('DELETE', `/api/sync/machines/${a.id}/forget`);
    expect(unforgot.statusCode).toBe(200);
    expect((unforgot.json() as SyncResponse).forgotten).toEqual([]);
    expect((await call('POST', '/api/sync/pull')).statusCode).toBe(202);
    await scheduler.pullNow();
    expect(existsSync(dir)).toBe(true);
    expect(scheduler.getSyncStatus().lastPull?.machines).toEqual([{ machineId: a.id, status: 'updated' }]);
  });
});

describe('push and pull before setup', () => {
  it('answer 409 with what is missing, and pull with download off is download-off', async () => {
    const missing = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'passphrase'];
    expect(await outcomeOf(call('POST', '/api/sync/push'))).toEqual([409, { error: 'not-configured', missing }]);
    expect(await outcomeOf(call('POST', '/api/sync/pull'))).toEqual([409, { error: 'not-configured', missing }]);

    const fake = await connect();
    process.env[config.SYNC_SECRET_ENV_VAR] = SECRET;
    expect(await outcomeOf(call('POST', '/api/sync/push'))).toEqual([
      409,
      { error: 'not-configured', missing: ['passphrase'] },
    ]);
    const { keys, params } = await seedBucket(fake);
    config.saveKeys({ endpoint: fake.endpoint, bucket: fake.bucket }, keys, params);
    expect(await outcomeOf(call('POST', '/api/sync/push'))).toEqual([202, { started: true }]);
    await scheduler.pushNow();
    expect(await outcomeOf(call('POST', '/api/sync/pull'))).toEqual([409, { error: 'download-off' }]);
  });
});
