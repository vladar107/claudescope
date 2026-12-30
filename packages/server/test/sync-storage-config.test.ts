import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'claudescope-sync-storages-'));
const home = join(work, 'home');
process.env.CLAUDESCOPE_HOME = home;
mkdirSync(home, { recursive: true });

const settings = await import('../src/settings.js');
const { mirrorDirOf } = await import('../src/mirror-dirs.js');
const config = await import('../src/sync/config.js');
const storages = await import('../src/sync/storages.js');
const { newKdfParams } = await import('../src/sync/envelope.js');
const { LEGACY_STATUS_PATH, readStatus, statusPath, writeStatus } = await import('../src/sync/status.js');

const FIRST = {
  endpoint: 'https://first.example.com',
  region: 'eu-1',
  bucket: 'first-bucket',
  accessKeyId: 'FIRSTKEY',
};
const SECOND = {
  endpoint: 'https://second.example.com',
  region: 'eu-2',
  bucket: 'second-bucket',
  accessKeyId: 'SECONDKEY',
};
const ENV = {
  endpoint: 'CLAUDESCOPE_SYNC_ENDPOINT',
  region: 'CLAUDESCOPE_SYNC_REGION',
  bucket: 'CLAUDESCOPE_SYNC_BUCKET',
  accessKeyId: 'CLAUDESCOPE_SYNC_ACCESS_KEY_ID',
} as const;
const STORAGES_PATH = join(config.SYNC_STATE_DIR, 'storages.json');
const PREFS_PATH = join(config.SYNC_STATE_DIR, 'sync.json');

const newKeys = () => ({ encKey: randomBytes(32), checkKey: randomBytes(32) });
const writeState = (path: string, content: unknown): void => {
  mkdirSync(config.SYNC_STATE_DIR, { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
};
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((path) => [path, readFileSync(path, 'utf8')]),
  );

function create(values: Record<string, unknown>): string {
  const result = storages.createStorage(values);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.id;
}

function setFirstFromEnv(): void {
  for (const [field, name] of Object.entries(ENV)) process.env[name] = FIRST[field as keyof typeof FIRST];
}

function clearEnv(): void {
  for (const def of settings.SETTING_DEFS) {
    if (def.envVar) delete process.env[def.envVar];
  }
  delete process.env[config.SYNC_SECRET_ENV_VAR];
}

beforeEach(() => {
  clearEnv();
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  settings.resetSettingsCache();
});

afterAll(() => {
  clearEnv();
  rmSync(work, { recursive: true, force: true });
});

describe('a setup of a version with one storage', () => {
  it('is the storage "default", ready without a passphrase, and reading it writes nothing', () => {
    const forgotten = randomUUID();
    const hash = config.targetHash(FIRST);
    settings.saveSettings({
      syncEndpoint: FIRST.endpoint,
      syncRegion: FIRST.region,
      syncBucket: FIRST.bucket,
      syncAccessKeyId: FIRST.accessKeyId,
      syncDownload: true,
    });
    config.saveKeys(FIRST, newKeys(), newKdfParams());
    writeState(join(config.SYNC_STATE_DIR, 'credentials.json'), { secretAccessKey: 'old-secret' });
    writeState(PREFS_PATH, { projects: ['/a', '/b'], forgotten: [forgotten] });
    writeState(LEGACY_STATUS_PATH, { schema: 1, targetHash: hash, bucketBytes: 42 });
    const before = snapshot(home);

    expect(storages.syncStorages()).toEqual([
      { id: 'default', name: FIRST.bucket, ...FIRST, caFile: '', download: true },
    ]);
    expect(config.secretAccessKey('default')).toEqual({ value: 'old-secret', source: 'file' });
    expect(config.syncReadiness('default')).toEqual([]);
    expect(config.syncClient('default')?.target).toEqual(FIRST);
    expect([...storages.projectStorages()]).toEqual([
      ['/a', 'default'],
      ['/b', 'default'],
    ]);
    expect(storages.loadSyncPrefs('default').forgotten).toEqual([forgotten]);
    expect(readStatus(hash).bucketBytes).toBe(42);
    expect(snapshot(home)).toEqual(before);
  });

  it('stays where an older version reads it when a second storage is added', () => {
    settings.saveSettings({ syncEndpoint: FIRST.endpoint, syncBucket: FIRST.bucket });
    storages.saveProjects(['/a']);
    config.saveSecretAccessKey('first-secret');
    const second = create(SECOND);
    config.saveSecretAccessKey('second-secret', second);
    storages.assignProject('/b', second);
    storages.addForgotten(randomUUID(), second);

    expect(settings.syncBucket()).toBe(FIRST.bucket);
    expect(JSON.parse(readFileSync(PREFS_PATH, 'utf8'))).toMatchObject({ projects: ['/a'], forgotten: [] });
    expect(config.secretAccessKey()?.value).toBe('first-secret');
  });
});

describe('the environment variables', () => {
  it('set the first storage only', () => {
    setFirstFromEnv();
    process.env.CLAUDESCOPE_SYNC_DOWNLOAD = '1';
    process.env[config.SYNC_SECRET_ENV_VAR] = 'env-secret';
    const second = create({ ...SECOND, region: '' });

    expect(second).not.toBe('default');
    expect(storages.syncStorages().map((s) => s.id)).toEqual(['default', second]);
    expect(storages.syncStorage('default')).toMatchObject({ ...FIRST, download: true });
    expect(storages.syncStorage(second)).toMatchObject({ ...SECOND, region: 'auto', download: false });
    expect(storages.envFieldsOf(second)).toEqual([]);
    expect(config.secretAccessKey('default')?.source).toBe('env');
    expect(config.secretAccessKey(second)).toBeNull();
    expect(config.syncReadiness(second)).toEqual(['secretAccessKey', 'passphrase']);
  });

  it('win over a saved value, and the fields that they do not set can still be changed', () => {
    process.env[ENV.endpoint] = FIRST.endpoint;
    process.env[ENV.bucket] = FIRST.bucket;
    expect(storages.envFieldsOf('default')).toEqual(['endpoint', 'bucket']);
    expect(storages.updateStorage('default', { ...SECOND, name: 'Home', download: true })).toEqual({
      ok: true,
      id: 'default',
    });
    const now = { ...SECOND, endpoint: FIRST.endpoint, bucket: FIRST.bucket, name: 'Home', download: true };
    expect(storages.syncStorage('default')).toMatchObject(now);

    delete process.env[ENV.endpoint];
    delete process.env[ENV.bucket];
    expect(storages.syncStorage('default')).toMatchObject({ endpoint: '', bucket: '' });
  });
});

describe('two storages on one bucket', () => {
  const same = [FIRST.endpoint, `${FIRST.endpoint}/`, 'https://FIRST.example.com', 'https://first.example.com:443'];

  it('are refused on save, however the endpoint is written', () => {
    create(FIRST);
    const second = create(SECOND);
    for (const endpoint of same) {
      const values = { ...SECOND, endpoint, bucket: FIRST.bucket };
      expect(storages.createStorage(values), endpoint).toEqual({ ok: false, error: 'duplicate-storage' });
      expect(storages.updateStorage(second, values), endpoint).toEqual({ ok: false, error: 'duplicate-storage' });
    }
    expect(storages.updateStorage('default', SECOND)).toEqual({ ok: false, error: 'duplicate-storage' });
    expect(storages.syncStorages()).toMatchObject([FIRST, SECOND]);
    expect(storages.createStorage({ ...FIRST, bucket: 'third-bucket' }).ok).toBe(true);
    expect(storages.updateStorage(second, { bucket: SECOND.bucket, name: 'Same as before' }).ok).toBe(true);
  });

  it('that meet through a variable leave only the first one running', () => {
    create(FIRST);
    const second = create(SECOND);
    config.saveSecretAccessKey('a');
    config.saveSecretAccessKey('b', second);
    config.saveKeys(SECOND, newKeys(), newKdfParams());
    expect(config.syncReadiness(second)).toEqual([]);

    process.env[ENV.endpoint] = `${SECOND.endpoint}/`;
    process.env[ENV.bucket] = SECOND.bucket;
    expect(config.syncReadiness('default')).toEqual([]);
    expect(config.syncReadiness(second)).toEqual(['ownBucket']);
    expect(config.syncClient('default')).not.toBeNull();
    expect(config.syncClient(second)).toBeNull();
  });
});

describe('a project', () => {
  it('uploads to one storage at most', () => {
    create(FIRST);
    const [second, third] = [create(SECOND), create({ ...SECOND, bucket: 'third-bucket' })];
    expect(storages.projectStorages().size).toBe(0);

    for (const id of ['default', second, third]) storages.assignProject('/p', id);
    storages.assignProject('/q', second);
    expect(Object.fromEntries(storages.projectStorages())).toEqual({ '/p': third, '/q': second });
    for (const id of ['default', second]) expect(storages.loadSyncPrefs(id).projects).not.toContain('/p');

    storages.assignProject('/p', null);
    expect([...storages.projectStorages()]).toEqual([['/q', second]]);
  });

  it('that a damaged file gives to two storages has one', () => {
    writeState(PREFS_PATH, {
      projects: ['/p'],
      forgotten: [],
      storages: { '0000000a': { projects: ['/p', '/q'] }, '0000000b': { projects: ['/q', '/r'] } },
    });
    expect(Object.fromEntries(storages.projectStorages())).toEqual({
      '/p': 'default',
      '/q': '0000000a',
      '/r': '0000000b',
    });
    expect(storages.loadSyncPrefs('0000000b').projects).toEqual(['/r']);
  });
});

describe('damaged state files', () => {
  it('storages.json that is torn or no object reads as no further storages, and can be written again', () => {
    create(FIRST);
    create(SECOND);
    const whole = readFileSync(STORAGES_PATH, 'utf8');
    for (const content of [whole.slice(0, whole.length / 2), '', '[]', 'null', '{"storages":7,"kept":"x"}']) {
      writeState(STORAGES_PATH, content);
      expect(storages.syncStorages().map((s) => s.id), content).toEqual(['default']);
      expect(storages.keptMirrors(), content).toEqual([]);
    }
    const again = create(SECOND);
    expect(storages.syncStorages().map((s) => s.id)).toEqual(['default', again]);
  });

  it('storages.json drops malformed entries one by one', () => {
    const good = { id: '0000000a', name: 'Good', ...SECOND, caFile: '', download: true };
    writeState(STORAGES_PATH, {
      schema: 1,
      defaultName: ['x'],
      storages: [
        null,
        'text',
        { ...good, id: '../../etc' },
        { ...good, id: 'default' },
        { ...good, id: 7 },
        { ...good, id: '0000000b', endpoint: 'https://user:pass@second.example.com' },
        { ...good, id: '0000000c', bucket: '../other' },
        { ...good, id: '0000000d', caFile: 'relative.crt' },
        good,
        { ...good, name: 'Twice' },
        { ...good, id: '0000000e', bucket: 'no-switch', download: 'yes', name: 5 },
      ],
      kept: [null, 3, { id: '../../etc', name: 'x' }, { id: '0000000f' }, { id: '0000000a', name: 'Still used' }],
    });
    expect(storages.syncStorages()).toEqual([
      good,
      { ...good, id: '0000000e', bucket: 'no-switch', download: false, name: '' },
    ]);
    expect(storages.keptMirrors()).toEqual([{ id: '0000000f', name: '0000000f' }]);
  });

  it('sync.json drops the malformed part of one storage and keeps the others', () => {
    const id = randomUUID();
    writeState(PREFS_PATH, {
      projects: ['/a'],
      storages: {
        '../../etc': { projects: ['/x'] },
        '0000000a': 'text',
        '0000000b': { projects: 'text', forgotten: [id, '../etc', 4] },
        '0000000c': { projects: ['/c', '', null] },
      },
    });
    expect(Object.fromEntries(storages.projectStorages())).toEqual({ '/a': 'default', '/c': '0000000c' });
    expect(storages.loadSyncPrefs('0000000a')).toEqual({ projects: [], forgotten: [] });
    expect(storages.loadSyncPrefs('0000000b')).toEqual({ projects: [], forgotten: [id] });
  });

  it('credentials of one storage do not touch another', () => {
    create(FIRST);
    const second = create(SECOND);
    config.saveSecretAccessKey('first-secret');
    config.saveSecretAccessKey('second-secret', second);
    writeState(join(config.SYNC_STATE_DIR, `credentials-${second}.json`), '{"secretAcc');
    expect(config.secretAccessKey(second)).toBeNull();
    expect(config.secretAccessKey('default')?.value).toBe('first-secret');
  });
});

describe('what belongs to a storage', () => {
  it('has a secret, forgotten machines and a mirror directory of its own', () => {
    create(FIRST);
    const second = create(SECOND);
    const [a, b] = [randomUUID(), randomUUID()];
    config.saveSecretAccessKey('first-secret');
    config.saveSecretAccessKey('second-secret', second);
    storages.addForgotten(a);
    storages.addForgotten(b, second);
    storages.removeForgotten(a, second);

    expect(config.secretAccessKey('default')?.value).toBe('first-secret');
    expect(config.secretAccessKey(second)?.value).toBe('second-secret');
    expect(storages.loadSyncPrefs('default').forgotten).toEqual([a]);
    expect(storages.loadSyncPrefs(second).forgotten).toEqual([b]);
    expect(mirrorDirOf('default')).toBe(join(home, 'mirror'));
    expect(mirrorDirOf(second)).toBe(join(home, 'mirrors', second));
    for (const bad of ['', '..', '../mirror', '0000000A', '0000000a/..']) expect(() => mirrorDirOf(bad)).toThrow();
  });

  it.skipIf(process.platform === 'win32')('is in files that only the owner can read', () => {
    create({ ...FIRST, name: 'First' });
    const second = create(SECOND);
    config.saveSecretAccessKey('second-secret', second);
    config.saveKeys(SECOND, newKeys(), newKdfParams());
    storages.assignProject('/p', second);
    writeStatus(config.targetHash(SECOND), { bucketBytes: 1, uploaded: ['/p'], leaving: [], moved: [] });

    const files = readdirSync(config.SYNC_STATE_DIR);
    for (const name of ['storages.json', 'sync.json', `credentials-${second}.json`]) expect(files).toContain(name);
    expect(files.map((f) => join(config.SYNC_STATE_DIR, f))).toContain(statusPath(config.targetHash(SECOND)));
    for (const name of files) expect(statSync(join(config.SYNC_STATE_DIR, name)).mode & 0o777, name).toBe(0o600);
    expect(readFileSync(STORAGES_PATH, 'utf8')).not.toContain('second-secret');
  });
});
