/**
 * Sync scheduler edges, against the fake S3 in a sandboxed state dir: one
 * push per interval however often the index changes, a tick during a run is
 * skipped and Push now joins it, status survives a module reload, errors land
 * as codes, stop silences a late run, Forget and Delete downloaded data
 * remove a mirror through the trash, and a target change asks for the
 * passphrase.
 *
 * Only setInterval/clearInterval are faked, so real HTTP to the fake S3
 * keeps working. A request held through `fake.onRequest` keeps a run in
 * flight. `reindex` and `pushOnce` are wrapped to count calls (a pass can
 * also be held in flight), `bucketBytes` can be held, and
 * `rename` can be made to fail for moves into the trash.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hold, sha256, sleep, until } from './helpers.js';
import type { FakeRequest, FakeS3 } from './fake-s3.js';
import { writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';
import { floorKdf, isManifestPut, nextTurn, relTo, uploadHarness, type Bucket } from './sync-upload-fixture.js';
import type { SyncKeys } from '../src/sync/envelope.js';
import type { Manifest } from '../src/sync/format.js';

const calls = vi.hoisted(() => ({ passes: 0, pushOnce: 0, cancelNextPush: false, failNextPush: null as Error | null }));
/** While `held` is set, a pass reads as in flight and `reindex()` joins `held` instead of starting one. */
const heldPass = vi.hoisted(() => ({ held: null as Promise<unknown> | null, joined: 0 }));
const heldBytes = vi.hoisted(() => ({ held: null as Promise<void> | null, reached: 0 }));
const renameFault = vi.hoisted(() => ({ intoDir: null as string | null, times: Infinity }));

vi.mock('../src/data/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/data/index.js')>();
  return {
    ...mod,
    isReindexInFlight: () => heldPass.held !== null || mod.isReindexInFlight(),
    reindex: () => {
      if (heldPass.held) {
        heldPass.joined++;
        return heldPass.held;
      }
      calls.passes++;
      return mod.reindex();
    },
  };
});

vi.mock('../src/sync/status.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/sync/status.js')>();
  return {
    ...mod,
    bucketBytes: async (opts: Parameters<typeof mod.bucketBytes>[0]) => {
      if (heldBytes.held) {
        heldBytes.reached++;
        await heldBytes.held;
      }
      return mod.bucketBytes(opts);
    },
  };
});

vi.mock('../src/sync/upload.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/sync/upload.js')>();
  return {
    ...mod,
    pushOnce: (opts: Parameters<typeof mod.pushOnce>[0]) => {
      calls.pushOnce++;
      if (calls.cancelNextPush) {
        calls.cancelNextPush = false;
  calls.failNextPush = null;
  logged.length = 0;
        return Promise.reject(new mod.PushCancelledError());
      }
      if (calls.failNextPush) {
        const err = calls.failNextPush;
        calls.failNextPush = null;
        return Promise.reject(err);
      }
      return mod.pushOnce(opts);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>();
  const rename: typeof mod.rename = (from, to) => {
    if (renameFault.intoDir && renameFault.times > 0 && String(to).startsWith(renameFault.intoDir)) {
      renameFault.times--;
      return Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }));
    }
    return mod.rename(from, to);
  };
  return { ...mod, default: { ...mod, rename }, rename };
});

const PASSPHRASE = 'scheduler passphrase';
const h = await uploadHarness({ prefix: 'claudescope-sync-scheduler-', passphrase: PASSPHRASE });

const { isReindexInFlight, reindex } = await import('../src/data/index.js');
const { getConnection, queryRows } = await import('../src/db/duckdb.js');
const { MIRROR_DIR } = await import('../src/config.js');
const { pauseIndexing, requestPass, resetIndexerLifecycle } = await import('../src/indexer-lifecycle.js');
const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const { seal } = await import('../src/sync/envelope.js');
const format = await import('../src/sync/format.js');
const { STATUS_PATH, passphraseNeededError, updateStatus } = await import('../src/sync/status.js');
const scheduler = await import('../src/sync/scheduler.js');

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Console;
const logged: { fields: Record<string, unknown>; msg: string }[] = [];
const capture = {
  info() {},
  debug() {},
  error(fields: Record<string, unknown>, msg: string) {
    logged.push({ fields, msg });
  },
  warn(fields: Record<string, unknown>, msg: string) {
    logged.push({ fields, msg });
  },
} as unknown as Console;
const ENV = {
  endpoint: 'CLAUDESCOPE_SYNC_ENDPOINT',
  bucket: 'CLAUDESCOPE_SYNC_BUCKET',
  accessKeyId: 'CLAUDESCOPE_SYNC_ACCESS_KEY_ID',
  download: 'CLAUDESCOPE_SYNC_DOWNLOAD',
  pushInterval: 'CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS',
  pullInterval: 'CLAUDESCOPE_SYNC_PULL_INTERVAL_MS',
} as const;


/** Hold every request matching `match`; each one is released by its index, or all at once. */
function holdEach(fake: FakeS3, match: (r: FakeRequest) => boolean) {
  const gates: (() => void)[] = [];
  fake.onRequest = (r) => (match(r) ? new Promise<void>((res) => gates.push(res)) : undefined);
  return {
    held: () => gates.length,
    release: (i: number) => gates[i]?.(),
    releaseAll: () => {
      fake.onRequest = undefined;
      for (const g of gates) g();
    },
  };
}

const isManifestGet = (r: FakeRequest): boolean => r.method === 'GET' && /^v1\/machines\/[^/]+\/manifest$/.test(r.key ?? '');
const TIMED_OUT = 'timed out' as const;
const within = <T,>(p: Promise<T>, ms = 3000): Promise<T | typeof TIMED_OUT> =>
  Promise.race([p, sleep(ms).then(() => TIMED_OUT)]) as Promise<T | typeof TIMED_OUT>;



/** A fresh bucket set up as the sync target, with keys saved the way setup saves them. */
async function connect(): Promise<{ bucket: Bucket; keys: SyncKeys }> {
  const bucket = await h.newBucket();
  process.env[ENV.endpoint] = bucket.fake.endpoint;
  process.env[ENV.bucket] = bucket.fake.bucket;
  process.env[ENV.accessKeyId] = bucket.fake.accessKeyId;
  process.env[config.SYNC_SECRET_ENV_VAR] = bucket.fake.secretAccessKey;
  const init = await format.initBucket(bucket.client, PASSPHRASE, { kdf: floorKdf() });
  if (init.status !== 'created') throw new Error('bucket already initialised');
  config.saveKeys({ endpoint: bucket.fake.endpoint, bucket: bucket.fake.bucket }, init.keys, init.params);
  return { bucket, keys: init.keys };
}


/** Another machine's push: one Claude Code session, sealed straight into the fake's store. */
function seedMachine(fake: FakeS3, keys: SyncKeys): { id: string; sessionId: string } {
  const id = randomUUID();
  const sessionId = randomUUID();
  const root = join(h.box.work, 'remote', id);
  const path = writeAgentSession('claude-code', root, { sessionId, cwd: `/tmp/remote-${id.slice(0, 8)}` });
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
  (await queryRows(await getConnection(), `SELECT id FROM sessions WHERE machine_id = '${machineId}'`)).map((r) =>
    String(r.id),
  );

const trashEntries = (): string[] =>
  existsSync(scheduler.SYNC_TRASH_DIR) ? readdirSync(scheduler.SYNC_TRASH_DIR) : [];

beforeEach(() => {
  scheduler.resetSyncSchedulerForTests();
  calls.passes = 0;
  calls.pushOnce = 0;
  calls.cancelNextPush = false;
  heldPass.held = null;
  heldPass.joined = 0;
  heldBytes.held = null;
  heldBytes.reached = 0;
  renameFault.intoDir = null;
  renameFault.times = Infinity;
  for (const name of Object.values(ENV)) delete process.env[name];
  rmSync(join(config.SYNC_STATE_DIR, 'sync.json'), { force: true });
  rmSync(STATUS_PATH, { force: true });
  rmSync(MIRROR_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  scheduler.stopSyncScheduler();
  vi.useRealTimers();
  settings.saveSettings({ syncDownload: null });
  // A pass a test kicked must not outlive it: the next test's `await reindex()` would join it.
  heldPass.held = null;
  while (isReindexInFlight()) await reindex().catch(() => {});
});

describe('push schedule', () => {
  it('pushes once per interval however many index changes land inside it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    process.env[ENV.pushInterval] = '60000';
    const { bucket } = await connect();
    const p = h.newClaudeProject('interval');
    config.saveProjects([p.cwd]);
    scheduler.startSyncScheduler(quiet);

    await reindex();
    for (let i = 0; i < 3; i++) {
      appendFileSync(p.path, nextTurn(p));
      await reindex();
    }
    expect(calls.pushOnce).toBe(0);

    vi.advanceTimersByTime(60_000);
    expect(scheduler.getSyncStatus().running.push).toBe(true);
    await scheduler.pushNow();

    expect(calls.pushOnce).toBe(1);
    expect(bucket.fake.requests.filter(isManifestPut)).toHaveLength(1);
    expect(scheduler.getSyncStatus()).toMatchObject({ lastPush: { outcome: 'pushed' }, running: { push: false } });
    expect(scheduler.getSyncStatus().bucketBytes).toBeGreaterThan(0);
  });

  it('skips a tick while a push runs, and Push now joins that push', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    process.env[ENV.pushInterval] = '60000';
    const { bucket } = await connect();
    const p = h.newClaudeProject('join');
    config.saveProjects([p.cwd]);
    await reindex();
    scheduler.startSyncScheduler(quiet);

    const gate = hold(bucket.fake, isManifestPut);
    vi.advanceTimersByTime(60_000);
    await until(gate.held);
    vi.advanceTimersByTime(60_000);
    const joined = scheduler.pushNow();
    expect(scheduler.pushNow()).toBe(joined);
    gate.release();
    await joined;

    expect(calls.pushOnce).toBe(1);
    expect(bucket.fake.requests.filter(isManifestPut)).toHaveLength(1);
  });

  it('records a push error as its code, without the raw error text', async () => {
    const { bucket } = await connect();
    const p = h.newClaudeProject('denied');
    config.saveProjects([p.cwd]);
    await reindex();
    const planted = `denied at ${bucket.fake.endpoint} for ${bucket.fake.accessKeyId}`;
    bucket.fake.failNext({ status: 403, code: 'AccessDenied', message: planted });

    await scheduler.pushNow();

    const status = scheduler.getSyncStatus();
    expect(status.lastPushError).toMatchObject({ code: 's3', s3Code: 'AccessDenied', httpStatus: 403 });
    expect(status.lastPush).toBeUndefined();
    const onDisk = readFileSync(STATUS_PATH, 'utf8');
    for (const text of [JSON.stringify(status), onDisk]) {
      expect(text).not.toContain(bucket.fake.endpoint);
      expect(text).not.toContain(bucket.fake.accessKeyId);
      expect(text).not.toContain('denied at');
    }
  });

  it('logs an unknown push error with its name, errno, and stack, an S3 error by its code only', async () => {
    const { bucket } = await connect();
    const p = h.newClaudeProject('log');
    config.saveProjects([p.cwd]);
    await reindex();
    scheduler.startSyncScheduler(capture);

    calls.failNextPush = Object.assign(new Error('disk trouble'), { code: 'EIO' });
    await scheduler.pushNow();
    const unknown = logged.find((l) => l.msg === 'sync: push failed')?.fields;
    expect(unknown).toMatchObject({ code: 'unknown', name: 'Error', errno: 'EIO' });
    expect(String(unknown?.stack)).toContain('disk trouble');

    logged.length = 0;
    const planted = `denied at ${bucket.fake.endpoint} for ${bucket.fake.accessKeyId}`;
    bucket.fake.failNext({ status: 403, code: 'AccessDenied', message: planted });
    await scheduler.pushNow();
    expect(logged.map((l) => l.fields)).toEqual([{ code: 's3', s3Code: 'AccessDenied', httpStatus: 403 }]);
  });

  it('a run that outlives a target change leaves the new target\'s status alone', async () => {
    await connect();
    const p = h.newClaudeProject('outlive');
    config.saveProjects([p.cwd]);
    await reindex();

    let release!: () => void;
    heldBytes.held = new Promise<void>((r) => (release = r));
    const run = scheduler.pushNow();
    await until(() => heldBytes.reached === 1);
    process.env[ENV.bucket] = 'another-bucket';
    const next = config.syncTarget()!;
    updateStatus(config.targetHash(next), (s) => ({ ...s, lastPushError: passphraseNeededError(new Date()) }));
    release();
    await run;

    expect(scheduler.getSyncStatus().lastPushError?.code).toBe('passphrase-needed');
  });

  it('pushes again after a stop and a fresh start', async () => {
    await connect();
    const p = h.newClaudeProject('restart');
    config.saveProjects([p.cwd]);
    await reindex();
    scheduler.startSyncScheduler(quiet);
    scheduler.stopSyncScheduler();
    scheduler.startSyncScheduler(quiet);

    await scheduler.pushNow();

    expect(scheduler.getSyncStatus().lastPush?.outcome).toBe('pushed');
  });

  it('a push cancelled by a purge is a skipped tick, not an error', async () => {
    await connect();
    const p = h.newClaudeProject('purged');
    config.saveProjects([p.cwd]);
    await reindex();
    calls.cancelNextPush = true;

    await scheduler.pushNow();

    expect(calls.pushOnce).toBe(1);
    const status = scheduler.getSyncStatus();
    expect(status.lastPushError).toBeUndefined();
    expect(status.lastPush).toBeUndefined();
  });

  it('asks for the passphrase once the bucket setting names another bucket', async () => {
    await connect();
    const p = h.newClaudeProject('retarget');
    config.saveProjects([p.cwd]);
    process.env[ENV.bucket] = 'another-bucket';

    await scheduler.pushNow();

    expect(calls.pushOnce).toBe(0);
    expect(scheduler.getSyncStatus().lastPushError?.code).toBe('passphrase-needed');
  });
});

describe('pull, stop, forget, and delete', () => {
  it('Pull now right after Forget starts a fresh pull instead of joining the aborted one', async () => {
    process.env[ENV.download] = '1';
    const { bucket, keys } = await connect();
    const a = seedMachine(bucket.fake, keys);
    const b = seedMachine(bucket.fake, keys);
    const gate = hold(bucket.fake, isManifestGet);
    const aborted = scheduler.pullNow();
    await until(gate.held);

    const forgot = scheduler.forgetMachine(a.id);
    const fresh = scheduler.pullNow();
    expect(fresh).not.toBe(aborted);
    gate.release();
    await fresh;
    if (forgot.ok) await forgot.done;

    const machines = scheduler.getSyncStatus().lastPull?.machines ?? [];
    expect(machines).toEqual([{ machineId: b.id, status: 'updated' }]);
  });

  it('a pull tick after Forget runs a fresh pull', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    process.env[ENV.download] = '1';
    process.env[ENV.pullInterval] = '60000';
    const { bucket, keys } = await connect();
    const a = seedMachine(bucket.fake, keys);
    const b = seedMachine(bucket.fake, keys);
    scheduler.startSyncScheduler(quiet);
    const gate = hold(bucket.fake, isManifestGet);
    void scheduler.pullNow();
    await until(gate.held);

    scheduler.forgetMachine(a.id);
    vi.advanceTimersByTime(60_000);
    gate.release();
    await until(() => scheduler.getSyncStatus().lastPull !== undefined);

    expect(scheduler.getSyncStatus().lastPull?.machines.map((m) => m.machineId)).toEqual([b.id]);
  });

  it('Delete downloaded data aborts a running pull instead of waiting for it', async () => {
    settings.saveSettings({ syncDownload: true });
    const { bucket, keys } = await connect();
    seedMachine(bucket.fake, keys);
    seedMachine(bucket.fake, keys);
    const gates = holdEach(bucket.fake, isManifestGet);
    try {
      const pull = scheduler.pullNow();
      await until(() => gates.held() === 1);
      settings.saveSettings({ syncDownload: false });
      const deleted = scheduler.deleteDownloadedData();
      gates.release(0);

      expect(await within(deleted)).toEqual({ ok: true });
      await pull;
      expect(gates.held()).toBe(1);
    } finally {
      gates.releaseAll();
    }
  });

  it('turning download off aborts a running pull', async () => {
    settings.saveSettings({ syncDownload: true });
    const { bucket, keys } = await connect();
    seedMachine(bucket.fake, keys);
    seedMachine(bucket.fake, keys);
    scheduler.startSyncScheduler(quiet);
    const gates = holdEach(bucket.fake, isManifestGet);
    try {
      const pull = scheduler.pullNow();
      await until(() => gates.held() === 1);
      settings.saveSettings({ syncDownload: false });
      scheduler.rearmSyncTimers();
      gates.release(0);

      expect(await within(pull)).toBeUndefined();
      expect(gates.held()).toBe(1);
      expect(scheduler.getSyncStatus().lastPull).toBeUndefined();
    } finally {
      gates.releaseAll();
    }
  });

  it('after stop, a pull finishing late neither kicks a pass nor writes status', async () => {
    process.env[ENV.download] = '1';
    const { bucket, keys } = await connect();
    seedMachine(bucket.fake, keys);
    scheduler.startSyncScheduler(quiet);

    const gate = hold(bucket.fake, (r) => r.method === 'GET' && !!r.key?.includes('/seg/'));
    const late = scheduler.pullNow();
    await until(gate.held);
    scheduler.stopSyncScheduler();
    gate.release();
    await late;
    await sleep(50);

    expect(calls.passes).toBe(0);
    expect(existsSync(STATUS_PATH)).toBe(false);
  });

  it('after stop, a push whose status write was pending writes nothing', async () => {
    const { bucket } = await connect();
    const p = h.newClaudeProject('stop-record');
    config.saveProjects([p.cwd]);
    await reindex();

    let release!: () => void;
    heldBytes.held = new Promise<void>((r) => (release = r));
    const run = scheduler.pushNow();
    await until(() => heldBytes.reached === 1);
    scheduler.stopSyncScheduler();
    release();
    await run;

    expect(bucket.fake.requests.filter(isManifestPut)).toHaveLength(1);
    expect(existsSync(STATUS_PATH)).toBe(false);
  });

  it('starts no pass once stopped while waiting for an in-flight pass to drain', async () => {
    let release!: () => void;
    heldPass.held = new Promise<void>((r) => (release = r));
    const forgot = scheduler.forgetMachine(randomUUID());
    if (!forgot.ok) throw new Error('forget refused');
    await until(() => heldPass.joined === 1);

    scheduler.stopSyncScheduler();
    heldPass.held = null;
    release();
    await forgot.done;

    expect(calls.passes).toBe(0);
  });

  it('a push from before a stop writes no status after a fresh start', async () => {
    await connect();
    const p = h.newClaudeProject('restart-record');
    config.saveProjects([p.cwd]);
    await reindex();

    let release!: () => void;
    heldBytes.held = new Promise<void>((r) => (release = r));
    const run = scheduler.pushNow();
    await until(() => heldBytes.reached === 1);
    scheduler.stopSyncScheduler();
    scheduler.startSyncScheduler(quiet);
    release();
    await run;

    expect(existsSync(STATUS_PATH)).toBe(false);
  });

  it('a pass drain from before a stop starts no pass after a fresh start', async () => {
    let release!: () => void;
    heldPass.held = new Promise<void>((r) => (release = r));
    const forgot = scheduler.forgetMachine(randomUUID());
    if (!forgot.ok) throw new Error('forget refused');
    await until(() => heldPass.joined === 1);

    scheduler.stopSyncScheduler();
    scheduler.startSyncScheduler(quiet);
    heldPass.held = null;
    release();
    await forgot.done;

    expect(calls.passes).toBe(0);
  });

  it('kicks no pass while indexing is paused', async () => {
    const id = randomUUID();
    writeMirrorMachine(MIRROR_DIR, id);
    pauseIndexing();
    try {
      const forgot = scheduler.forgetMachine(id);
      if (!forgot.ok) throw new Error('forget refused');
      await forgot.done;
      expect(existsSync(join(MIRROR_DIR, id))).toBe(false);
      expect(calls.passes).toBe(0);
    } finally {
      resetIndexerLifecycle();
    }
  });

  it('forgets a machine: persisted first, mirror and rows gone, never pulled again; other pulls go on', async () => {
    process.env[ENV.download] = '1';
    const { bucket, keys } = await connect();
    const a = seedMachine(bucket.fake, keys);
    await scheduler.pullNow();
    await requestPass();
    expect(await sessionsOf(a.id)).toEqual([a.sessionId]);

    const b = seedMachine(bucket.fake, keys);
    const gate = hold(bucket.fake, (r) => r.method === 'GET' && r.key === format.manifestKey(b.id));
    const aborted = scheduler.pullNow();
    await until(gate.held);

    const forgot = scheduler.forgetMachine(a.id);
    expect(forgot.ok).toBe(true);
    if (!forgot.ok) return;
    expect(config.loadSyncPrefs().forgotten).toEqual([a.id]);
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(true);
    gate.release();
    await aborted;
    await forgot.done;

    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(false);
    expect(trashEntries()).toEqual([]);
    expect(await sessionsOf(a.id)).toEqual([]);
    expect(scheduler.getSyncStatus().lastPullError).toBeUndefined();

    await scheduler.pullNow();
    const machines = scheduler.getSyncStatus().lastPull?.machines ?? [];
    expect(machines.map((m) => m.machineId)).toEqual([b.id]);
    expect(machines[0]?.status).toBe('updated');
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(false);
    expect(existsSync(join(MIRROR_DIR, b.id))).toBe(true);
  });

  it('rejects forgetting this machine or a malformed id', () => {
    expect(scheduler.forgetMachine(h.machineId)).toEqual({ ok: false, error: 'local-machine' });
    expect(scheduler.forgetMachine('../etc')).toEqual({ ok: false, error: 'invalid-id' });
    expect(config.loadSyncPrefs().forgotten).toEqual([]);
  });

  it('retries a failed move to the trash on the next sweep', async () => {
    process.env[ENV.download] = '1';
    const { bucket, keys } = await connect();
    const a = seedMachine(bucket.fake, keys);
    await scheduler.pullNow();
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(true);

    renameFault.intoDir = scheduler.SYNC_TRASH_DIR;
    const forgot = scheduler.forgetMachine(a.id);
    if (!forgot.ok) throw new Error('forget refused');
    await forgot.done;
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(true);
    expect(scheduler.getSyncStatus().lastPullError).toBeUndefined();

    renameFault.intoDir = null;
    const kicks = calls.passes;
    await scheduler.pullNow();
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(false);
    expect(trashEntries()).toEqual([]);
    expect(calls.passes).toBeGreaterThan(kicks);
  });

  it('retries a failed move once the in-flight pass is done', async () => {
    const id = randomUUID();
    writeMirrorMachine(MIRROR_DIR, id);
    renameFault.intoDir = scheduler.SYNC_TRASH_DIR;
    renameFault.times = 1;

    const forgot = scheduler.forgetMachine(id);
    if (!forgot.ok) throw new Error('forget refused');
    await forgot.done;

    expect(renameFault.times).toBe(0);
    expect(existsSync(join(MIRROR_DIR, id))).toBe(false);
    expect(trashEntries()).toEqual([]);
  });

  it('with download off, the push tick retries a failed move', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    process.env[ENV.pushInterval] = '60000';
    const id = randomUUID();
    writeMirrorMachine(MIRROR_DIR, id);
    scheduler.startSyncScheduler(quiet);
    renameFault.intoDir = scheduler.SYNC_TRASH_DIR;
    const forgot = scheduler.forgetMachine(id);
    if (!forgot.ok) throw new Error('forget refused');
    await forgot.done;
    expect(existsSync(join(MIRROR_DIR, id))).toBe(true);

    renameFault.intoDir = null;
    vi.advanceTimersByTime(60_000);
    // The tick renames the dir into the trash, then empties the trash: wait for both.
    await until(() => !existsSync(join(MIRROR_DIR, id)) && trashEntries().length === 0);
    expect(trashEntries()).toEqual([]);
  });

  it('deletes downloaded data only with download off, then the rows go', async () => {
    process.env[ENV.download] = '1';
    const { bucket, keys } = await connect();
    const a = seedMachine(bucket.fake, keys);
    await scheduler.pullNow();
    await requestPass();
    expect(await sessionsOf(a.id)).toEqual([a.sessionId]);

    expect(await scheduler.deleteDownloadedData()).toEqual({ ok: false, error: 'download-forced-by-env' });
    delete process.env[ENV.download];
    settings.saveSettings({ syncDownload: true });
    expect(await scheduler.deleteDownloadedData()).toEqual({ ok: false, error: 'download-on' });
    expect(existsSync(join(MIRROR_DIR, a.id))).toBe(true);

    settings.saveSettings({ syncDownload: false });
    expect(await scheduler.deleteDownloadedData()).toEqual({ ok: true });
    expect(existsSync(MIRROR_DIR)).toBe(false);
    expect(trashEntries()).toEqual([]);
    expect(scheduler.getSyncStatus().lastPull).toBeUndefined();
    await requestPass();
    expect(await sessionsOf(a.id)).toEqual([]);
  });
});

// Last: after vi.resetModules, a dynamic import of a server module would open a second index connection.
describe('a restart', () => {
  it('keeps the status across a module reload, and a reloaded process runs nothing', async () => {
    const { bucket } = await connect();
    const p = h.newClaudeProject('reload');
    config.saveProjects([p.cwd]);
    await reindex();
    await scheduler.pushNow();
    const done = scheduler.getSyncStatus();
    expect(done.lastPush?.outcome).toBe('pushed');

    appendFileSync(p.path, nextTurn(p));
    await reindex();
    const gate = hold(bucket.fake, isManifestPut);
    const inFlight = scheduler.pushNow();
    await until(gate.held);
    expect(scheduler.getSyncStatus().running.push).toBe(true);

    vi.resetModules();
    const fresh = await import('../src/sync/scheduler.js');
    expect(fresh.getSyncStatus()).toEqual({ ...done, running: { push: false, pull: false, purge: false } });

    gate.release();
    await inFlight;
  });
});
