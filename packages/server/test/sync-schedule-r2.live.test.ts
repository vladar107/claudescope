/**
 * Live sync scheduler round trip against a real R2 bucket. Opt-in: needs
 * CLAUDESCOPE_R2_LIVE=1 and ~/.config/claudescope-r2-test.env
 * (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY).
 *
 * Machine A pushes a session through the scheduler's real inputs (the
 * CLAUDESCOPE_SYNC_* env vars, saved keys, opted projects); the sandbox then
 * becomes machine B and pulls it. No bucket.json is written: the bucket may
 * be shared with another run under another passphrase. Everything under
 * machine A's prefix is deleted afterwards.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxEnv, writeAgentSession, type Sandbox } from './mirror-fixture.js';

const ENV_FILE = join(homedir(), '.config', 'claudescope-r2-test.env');
const enabled = process.env.CLAUDESCOPE_R2_LIVE === '1' && existsSync(ENV_FILE);

describe.skipIf(!enabled)('sync scheduler against live R2', () => {
  let box: Sandbox;
  let client: import('../src/sync/s3.js').S3Client | undefined;
  let machineA: string | undefined;
  let cwd: string;
  let mods: {
    reindex: typeof import('../src/data/index.js').reindex;
    closeConnection: typeof import('../src/db/duckdb.js').closeConnection;
    scheduler: typeof import('../src/sync/scheduler.js');
    machinePrefix: typeof import('../src/sync/format.js').machinePrefix;
    machine: typeof import('../src/machine.js');
    config: typeof import('../src/config.js');
  };

  beforeAll(async () => {
    box = sandboxEnv('claudescope-r2-schedule-');
    const env = parseEnv(readFileSync(ENV_FILE, 'utf8'));
    process.env.CLAUDESCOPE_SYNC_ENDPOINT = env.R2_ENDPOINT ?? '';
    process.env.CLAUDESCOPE_SYNC_BUCKET = env.R2_BUCKET ?? '';
    process.env.CLAUDESCOPE_SYNC_REGION = 'auto';
    process.env.CLAUDESCOPE_SYNC_ACCESS_KEY_ID = env.R2_ACCESS_KEY_ID ?? '';
    process.env.CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY = env.R2_SECRET_ACCESS_KEY ?? '';
    process.env.CLAUDESCOPE_SYNC_DOWNLOAD = '1';

    const { reindex } = await import('../src/data/index.js');
    const { closeConnection } = await import('../src/db/duckdb.js');
    const scheduler = await import('../src/sync/scheduler.js');
    const { machinePrefix } = await import('../src/sync/format.js');
    const { S3Client } = await import('../src/sync/s3.js');
    const { newKdfParams, deriveKeys } = await import('../src/sync/envelope.js');
    const { saveKeys, saveProjects } = await import('../src/sync/config.js');
    const machine = await import('../src/machine.js');
    const config = await import('../src/config.js');
    mods = { reindex, closeConnection, scheduler, machinePrefix, machine, config };

    client = new S3Client({
      endpoint: env.R2_ENDPOINT ?? '',
      region: 'auto',
      bucket: env.R2_BUCKET ?? '',
      accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
    });
    const params = newKdfParams();
    const keys = await deriveKeys(randomBytes(24).toString('base64'), params);
    saveKeys({ endpoint: env.R2_ENDPOINT ?? '', bucket: env.R2_BUCKET ?? '' }, keys, params);

    machineA = machine.localMachine().id;
    cwd = `/tmp/r2-sched-${randomBytes(4).toString('hex')}`;
    writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId: randomUUID(), cwd });
    await reindex();
    saveProjects([cwd]);
  }, 60_000);

  // Runs after a failed test too: nothing of this run stays in the bucket.
  afterAll(async () => {
    try {
      mods?.scheduler.stopSyncScheduler();
      if (client && machineA) {
        const listed: string[] = [];
        for await (const page of client.listObjects(mods.machinePrefix(machineA))) {
          listed.push(...page.objects.map((o) => o.key));
        }
        for (const key of listed) await client.deleteObject(key).catch(() => undefined);
      }
    } finally {
      await mods?.closeConnection();
      if (box) rmSync(box.work, { recursive: true, force: true });
    }
  }, 120_000);

  it('pushes as machine A, then pulls it as machine B', async () => {
    await mods.scheduler.pushNow();
    const afterPush = mods.scheduler.getSyncStatus();
    expect(afterPush.lastPushError).toBeUndefined();
    expect(afterPush.lastPush?.outcome).toBe('pushed');

    // Become machine B: a fresh identity in the same sandbox.
    const idB = randomUUID();
    writeFileSync(
      mods.config.MACHINE_IDENTITY_PATH,
      JSON.stringify({ id: idB, installNonce: randomBytes(16).toString('hex'), createdAt: new Date().toISOString() }),
      { mode: mods.config.STATE_FILE_MODE },
    );
    mods.machine.resetLocalMachineForTests();
    expect(mods.machine.localMachine().id).toBe(idB);

    await mods.scheduler.pullNow();
    const afterPull = mods.scheduler.getSyncStatus();
    expect(afterPull.lastPullError).toBeUndefined();
    // Other runs' machines in the bucket report `skipped` (decrypt): assert on A only.
    expect(afterPull.lastPull?.machines.find((m) => m.machineId === machineA)?.status).toBe('updated');
    expect(existsSync(join(box.mirrorDir, machineA!))).toBe(true);
  }, 180_000);
});
