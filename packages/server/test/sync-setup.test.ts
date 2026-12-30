import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeS3, type FakeS3 } from './fake-s3.js';
import { hold, until } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-sync-setup-'));
const home = join(work, 'home');
process.env.CLAUDESCOPE_HOME = home;
mkdirSync(home, { recursive: true });

const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const storages = await import('../src/sync/storages.js');
const { BUCKET_JSON_KEY, initBucket } = await import('../src/sync/format.js');
const { S3Client } = await import('../src/sync/s3.js');
const { setCredentials, setProjectStorage, setupPassphrase } = await import('../src/sync/setup.js');
type KdfParams = import('../src/sync/envelope.js').KdfParams;

const PASS = 'correct horse battery staple';
const fastKdf = (): KdfParams => ({ kdf: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: randomBytes(16).toString('base64') });

let s3: FakeS3;
let target: { endpoint: string; bucket: string };

function client() {
  return new S3Client({
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: s3.bucket,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
  });
}

async function seedBucket(passphrase = PASS): Promise<KdfParams> {
  const init = await initBucket(client(), passphrase, { kdf: fastKdf() });
  if (init.status !== 'created') throw new Error('seed failed');
  return init.params;
}

beforeEach(async () => {
  for (const def of settings.SETTING_DEFS) {
    if (def.envVar) delete process.env[def.envVar];
  }
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  settings.resetSettingsCache();
  s3 = await startFakeS3();
  process.env.CLAUDESCOPE_SYNC_ENDPOINT = s3.endpoint;
  process.env.CLAUDESCOPE_SYNC_REGION = s3.region;
  process.env.CLAUDESCOPE_SYNC_BUCKET = s3.bucket;
  process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = s3.accessKeyId;
  process.env[config.SYNC_SECRET_ENV_VAR] = s3.secretAccessKey;
  target = { endpoint: s3.endpoint, bucket: s3.bucket };
});

afterEach(() => s3.close());
afterAll(() => {
  for (const def of settings.SETTING_DEFS) {
    if (def.envVar) delete process.env[def.envVar];
  }
  delete process.env[config.SYNC_SECRET_ENV_VAR];
  rmSync(work, { recursive: true, force: true });
});

describe('setupPassphrase', () => {
  it('opens an initialised bucket and saves keys pinned to its params', async () => {
    const params = await seedBucket();
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ status: 'opened' });
    const saved = config.loadKeys(target);
    expect(saved?.params).toEqual(params);
    expect(saved?.keys.encKey.length).toBe(32);
  });

  it('creates an empty bucket only with create, and the keys open it', async () => {
    expect(await setupPassphrase({ passphrase: PASS, create: true })).toEqual({ status: 'created' });
    expect(s3.objects.has(BUCKET_JSON_KEY)).toBe(true);
    const created = config.loadKeys(target);
    expect(created).not.toBeNull();

    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ status: 'opened' });
    expect(config.loadKeys(target)?.keys.encKey.equals(created!.keys.encKey)).toBe(true);
  });

  it('an empty bucket without create is not-initialized and writes nothing', async () => {
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'not-initialized' });
    expect(await setupPassphrase({ passphrase: PASS, create: 'yes' })).toEqual({ error: 'not-initialized' });
    expect(s3.objects.size).toBe(0);
    expect(s3.requests.filter((r) => r.method === 'PUT')).toEqual([]);
    expect(config.loadKeys(target)).toBeNull();
  });

  it('a wrong passphrase saves no keys', async () => {
    await seedBucket();
    expect(await setupPassphrase({ passphrase: 'not the passphrase' })).toEqual({ error: 'wrong-passphrase' });
    expect(config.loadKeys(target)).toBeNull();
  });

  it('create on a bucket another machine initialised opens it with the same passphrase', async () => {
    await seedBucket();
    expect(await setupPassphrase({ passphrase: PASS, create: true })).toEqual({ status: 'opened' });
    expect(await setupPassphrase({ passphrase: 'another long passphrase', create: true })).toEqual({
      error: 'wrong-passphrase',
    });
  });

  it('pinned params that differ from bucket.json are a kdf-mismatch and keep the saved keys', async () => {
    await seedBucket();
    const pinnedKeys = { encKey: randomBytes(32), checkKey: randomBytes(32) };
    config.saveKeys(target, pinnedKeys, fastKdf());
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'kdf-mismatch' });
    expect(config.loadKeys(target)?.keys.encKey.equals(pinnedKeys.encKey)).toBe(true);
  });

  it('a second call while one runs is busy, and the flag is released after', async () => {
    await seedBucket();
    const first = setupPassphrase({ passphrase: PASS });
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'busy' });
    expect(await first).toEqual({ status: 'opened' });
    expect(await setupPassphrase({ passphrase: 'wrong but valid' })).toEqual({ error: 'wrong-passphrase' });
  });

  it('is busy for the storage whose server does not answer, and not for another one', async () => {
    await seedBucket();
    const other = await startFakeS3({ bucket: 'other-bucket' });
    try {
      const { endpoint, bucket, region, accessKeyId, secretAccessKey } = other;
      const added = storages.createStorage({ endpoint, bucket, region, accessKeyId });
      if (!added.ok) throw new Error(added.error);
      expect(setCredentials(secretAccessKey, added.id)).toEqual({ ok: true });
      const gate = hold(s3, () => true);
      const first = setupPassphrase({ passphrase: PASS });
      await until(gate.held);

      expect(await setupPassphrase({ passphrase: PASS, create: true }, added.id)).toEqual({ status: 'created' });
      expect(config.loadKeys(other)).not.toBeNull();
      expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'busy' });
      expect(config.loadKeys(target)).toBeNull();

      gate.release();
      expect(await first).toEqual({ status: 'opened' });
    } finally {
      await other.close();
    }
  });

  it('a bucket edit while setup runs saves the keys under the original target only', async () => {
    await seedBucket();
    const running = setupPassphrase({ passphrase: PASS });
    process.env.CLAUDESCOPE_SYNC_BUCKET = 'another-bucket';
    expect(await running).toEqual({ status: 'opened' });
    expect(config.loadKeys(target)).not.toBeNull();
    expect(config.loadKeys({ endpoint: s3.endpoint, bucket: 'another-bucket' })).toBeNull();
  });

  it('keys that cannot be saved locally are local-io, not an S3 error, and carry no raw text', async () => {
    await seedBucket();
    writeFileSync(config.SYNC_STATE_DIR, '');
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'local-io' });
  });

  it('without a client is not-configured', async () => {
    delete process.env[config.SYNC_SECRET_ENV_VAR];
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'not-configured' });
  });

  it('refuses an empty, short (on create), or over-long passphrase before any request', async () => {
    expect(await setupPassphrase({ passphrase: '' })).toEqual({ error: 'invalid-passphrase' });
    expect(await setupPassphrase({ passphrase: 42 })).toEqual({ error: 'invalid-passphrase' });
    expect(await setupPassphrase({ passphrase: 'eleven char', create: true })).toEqual({ error: 'invalid-passphrase' });
    expect(await setupPassphrase({ passphrase: 'x'.repeat(1025) })).toEqual({ error: 'invalid-passphrase' });
    expect(s3.requests).toEqual([]);
  });

  it('bucket.json with weak KDF params is bucket-invalid', async () => {
    await seedBucket();
    const obj = s3.objects.get(BUCKET_JSON_KEY)!;
    const json = JSON.parse(obj.body.toString('utf8'));
    json.kdf.N = 2 ** 10;
    s3.objects.set(BUCKET_JSON_KEY, { ...obj, body: Buffer.from(JSON.stringify(json)) });
    expect(await setupPassphrase({ passphrase: PASS })).toEqual({ error: 'bucket-invalid' });
  });

  it('no result carries the passphrase, the S3 secret, or raw error text', async () => {
    const results: unknown[] = [];
    s3.failNext({ status: 403, code: 'AccessDenied', message: `planted ${PASS} ${s3.endpoint}` });
    const denied = await setupPassphrase({ passphrase: PASS });
    expect(denied).toMatchObject({ error: 's3', syncError: { code: 's3', s3Code: 'AccessDenied', httpStatus: 403 } });
    results.push(denied);
    results.push(await setupPassphrase({ passphrase: PASS }));
    await seedBucket();
    results.push(await setupPassphrase({ passphrase: `${PASS}!` }));
    results.push(await setupPassphrase({ passphrase: PASS }));
    const text = JSON.stringify(results);
    for (const leak of [PASS, s3.secretAccessKey, s3.accessKeyId, s3.endpoint, 'planted']) {
      expect(text).not.toContain(leak);
    }
  });
});

describe('setCredentials', () => {
  it('saves a trimmed secret, clears with null, and rejects bad input', () => {
    delete process.env[config.SYNC_SECRET_ENV_VAR];
    expect(setCredentials('  abc/DEF+123  ')).toEqual({ ok: true });
    expect(config.secretAccessKey()).toEqual({ value: 'abc/DEF+123', source: 'file' });
    for (const bad of ['', '   ', 'has space', 'tab\tinside', 'nul\u0000', 'x'.repeat(257), 7, undefined]) {
      expect(setCredentials(bad)).toEqual({ error: 'invalid-secret' });
    }
    expect(config.secretAccessKey()?.value).toBe('abc/DEF+123');
    expect(setCredentials(null)).toEqual({ ok: true });
    expect(config.secretAccessKey()).toBeNull();
  });
});

describe('setProjectStorage', () => {
  it('assigns and clears one project, and rejects bad input without saving', () => {
    expect(setProjectStorage('/a', 'default')).toEqual({ ok: true });
    expect(setProjectStorage('/b', 'default')).toEqual({ ok: true });
    expect(setProjectStorage('/a', 'default')).toEqual({ ok: true });
    expect(storages.loadSyncPrefs().projects).toEqual(['/a', '/b']);
    for (const bad of [['/a'], null, undefined, '', 3, '/a\nb', 'x'.repeat(4097)]) {
      expect(setProjectStorage(bad, 'default')).toEqual({ error: 'invalid-project' });
    }
    for (const bad of ['deadbeef', '../etc', '__proto__', '', 3, undefined, ['default']]) {
      expect(setProjectStorage('/a', bad), String(bad)).toEqual({ error: 'unknown-storage' });
    }
    expect(storages.loadSyncPrefs().projects).toEqual(['/a', '/b']);
    expect(setProjectStorage('/a', null)).toEqual({ ok: true });
    expect(storages.loadSyncPrefs().projects).toEqual(['/b']);
  });
});
