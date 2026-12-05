/**
 * Sync configuration edges: env beats file for a sync scalar and the secret,
 * keys never cross targets (not by hash, not by a copied file), torn files
 * read as unset, files are owner-only, and the sync intervals' own minimum.
 *
 * CLAUDESCOPE_HOME is pointed at a temp dir before the modules are imported
 * (the state paths are computed at import time).
 */

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'claudescope-sync-config-'));
const home = join(work, 'home');
process.env.CLAUDESCOPE_HOME = home;
mkdirSync(home, { recursive: true });

const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const { newKdfParams } = await import('../src/sync/envelope.js');

const SECRET = 'planted-secret-value';
const targetA = { endpoint: 'https://a.example.com', bucket: 'bucket-a' };
const targetB = { endpoint: 'https://b.example.com', bucket: 'bucket-a' };
const newKeys = () => ({ encKey: randomBytes(32), checkKey: randomBytes(32) });
const keysFile = (t: { endpoint: string; bucket: string }) =>
  join(config.SYNC_STATE_DIR, `keys-${config.targetHash(t)}.json`);

beforeEach(() => {
  for (const def of settings.SETTING_DEFS) {
    if (def.envVar) delete process.env[def.envVar];
  }
  delete process.env[config.SYNC_SECRET_ENV_VAR];
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  settings.resetSettingsCache();
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('env beats file', () => {
  it('for a sync scalar', () => {
    settings.saveSettings({ syncBucket: 'from-file', syncPushIntervalMs: 120_000 });
    expect(settings.syncBucket()).toBe('from-file');

    process.env.CLAUDESCOPE_SYNC_BUCKET = 'from-env';
    process.env.CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS = '600000';
    expect(settings.resolveSetting('syncBucket')).toEqual({ value: 'from-env', source: 'env' });
    expect(settings.syncPushIntervalMs()).toBe(600_000);
  });

  it('for the secret, and an empty env var does not mask the file', () => {
    config.saveSecretAccessKey(SECRET);
    process.env[config.SYNC_SECRET_ENV_VAR] = '';
    expect(config.secretAccessKey()).toEqual({ value: SECRET, source: 'file' });

    process.env[config.SYNC_SECRET_ENV_VAR] = 'env-secret';
    expect(config.secretAccessKey()).toEqual({ value: 'env-secret', source: 'env' });

    delete process.env[config.SYNC_SECRET_ENV_VAR];
    config.saveSecretAccessKey(null);
    expect(config.secretAccessKey()).toBeNull();
  });

  it('an env interval below the minimum is ignored, not handed to the scheduler', () => {
    settings.saveSettings({ syncPullIntervalMs: 90_000 });
    process.env.CLAUDESCOPE_SYNC_PULL_INTERVAL_MS = '30000';
    expect(settings.resolveSetting('syncPullIntervalMs')).toEqual({ value: 90_000, source: 'file' });
    process.env.CLAUDESCOPE_SYNC_PULL_INTERVAL_MS = '0';
    expect(settings.resolveSetting('syncPullIntervalMs')).toEqual({ value: 0, source: 'env' });
  });
});

describe('keys are per target', () => {
  it('keys saved for one target are not returned for another', () => {
    const keys = newKeys();
    const params = newKdfParams();
    config.saveKeys(targetA, keys, params);

    const loaded = config.loadKeys({ endpoint: 'https://A.example.com/', bucket: 'bucket-a' });
    expect(loaded?.keys.encKey.equals(keys.encKey)).toBe(true);
    expect(loaded?.params).toEqual(params);
    expect(config.loadKeys(targetB)).toBeNull();
    expect(config.loadKeys({ ...targetA, bucket: 'bucket-b' })).toBeNull();
  });

  it('a keys file copied under another target hash is rejected', () => {
    config.saveKeys(targetA, newKeys(), newKdfParams());
    const otherBucket = { ...targetA, bucket: 'bucket-b' };
    for (const t of [otherBucket, targetB]) {
      copyFileSync(keysFile(targetA), keysFile(t));
      expect(config.loadKeys(t)).toBeNull();
    }
  });

  it('a target change leaves the new target asking for the passphrase', () => {
    settings.saveSettings({ syncEndpoint: targetA.endpoint, syncBucket: targetA.bucket, syncAccessKeyId: 'AKID' });
    config.saveSecretAccessKey(SECRET);
    config.saveKeys(targetA, newKeys(), newKdfParams());
    expect(config.syncReadiness()).toEqual([]);

    process.env.CLAUDESCOPE_SYNC_BUCKET = 'bucket-b';
    expect(config.syncReadiness()).toEqual(['passphrase']);
  });
});

describe('torn files read as unset', () => {
  it('keys, credentials, and sync.json', () => {
    config.saveKeys(targetA, newKeys(), newKdfParams());
    config.saveSecretAccessKey(SECRET);
    config.saveProjects(['/p']);
    for (const name of [`keys-${config.targetHash(targetA)}.json`, 'credentials.json', 'sync.json']) {
      const path = join(config.SYNC_STATE_DIR, name);
      writeFileSync(path, readFileSync(path, 'utf8').slice(0, 20));
    }
    expect(config.loadKeys(targetA)).toBeNull();
    expect(config.secretAccessKey()).toBeNull();
    expect(config.loadSyncPrefs()).toEqual({ projects: [], forgotten: [] });
  });

  it('sync.json drops malformed entries one by one', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    mkdirSync(config.SYNC_STATE_DIR, { recursive: true });
    writeFileSync(
      join(config.SYNC_STATE_DIR, 'sync.json'),
      JSON.stringify({ projects: ['/p', '', 3, '/p'], forgotten: [id, '../etc', id.toUpperCase()] }),
    );
    expect(config.loadSyncPrefs()).toEqual({ projects: ['/p'], forgotten: [id] });
  });
});

describe.skipIf(process.platform === 'win32')('owner-only files', () => {
  it('creates the sync dir 0700 and every file 0600', () => {
    config.saveSecretAccessKey(SECRET);
    config.saveKeys(targetA, newKeys(), newKdfParams());
    config.addForgotten('0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(statSync(config.SYNC_STATE_DIR).mode & 0o777).toBe(0o700);
    for (const name of ['credentials.json', `keys-${config.targetHash(targetA)}.json`, 'sync.json']) {
      expect(statSync(join(config.SYNC_STATE_DIR, name)).mode & 0o777).toBe(0o600);
    }
  });
});

describe('interval validation', () => {
  it('sync intervals: 30000 rejected, 0 and 60000 accepted; reindex keeps its 1000 floor', () => {
    expect(settings.validateSettingsPatch({ syncPushIntervalMs: 30_000 }).errors.syncPushIntervalMs).toMatch(/60000/);
    expect(settings.validateSettingsPatch({ syncPullIntervalMs: 30_000 }).errors).toHaveProperty('syncPullIntervalMs');
    expect(settings.validateSettingsPatch({ syncPushIntervalMs: 0, syncPullIntervalMs: 60_000 }).errors).toEqual({});
    expect(settings.validateSettingsPatch({ reindexIntervalMs: 1000 }).errors).toEqual({});
  });
});

describe('endpoint validation', () => {
  it('a pasted bucket URL is refused on save and ignored from env', () => {
    const pasted = 'https://acct.r2.cloudflarestorage.com/my-bucket';
    expect(settings.validateSettingsPatch({ syncEndpoint: pasted }).errors.syncEndpoint).toMatch(/origin/);
    expect(settings.validateSettingsPatch({ syncEndpoint: 'acct.r2.cloudflarestorage.com' }).errors).toHaveProperty(
      'syncEndpoint',
    );
    expect(settings.validateSettingsPatch({ syncEndpoint: 'https://acct.r2.cloudflarestorage.com/' }).errors).toEqual({});

    process.env.CLAUDESCOPE_SYNC_ENDPOINT = pasted;
    try {
      expect(settings.syncEndpoint()).toBe('');
      expect(config.syncReadiness()).toContain('endpoint');
    } finally {
      delete process.env.CLAUDESCOPE_SYNC_ENDPOINT;
    }
  });
});

describe('clearing the secret', () => {
  it('removes a crashed write of credentials.json even under a live foreign pid', () => {
    config.saveSecretAccessKey(SECRET);
    const orphan = join(config.SYNC_STATE_DIR, `credentials.json.${process.ppid}.deadbeef.tmp`);
    writeFileSync(orphan, JSON.stringify({ secretAccessKey: SECRET }));

    config.saveSecretAccessKey(null);

    expect(existsSync(orphan)).toBe(false);
    expect(config.secretAccessKey()).toBeNull();
  });
});
