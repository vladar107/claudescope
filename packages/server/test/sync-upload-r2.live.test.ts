/**
 * Live sync push against a real R2 bucket. Opt-in: needs
 * CLAUDESCOPE_R2_LIVE=1 and ~/.config/claudescope-r2-test.env
 * (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY).
 *
 * Pushes from a sandbox with a fresh machine id and keys derived from a
 * random passphrase (no bucket.json), reads the result back through the same
 * client, and deletes everything under that machine's prefix afterwards.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FakeObject } from './fake-s3.js';
import { jsonl } from './helpers.js';
import { sandboxEnv, writeAgentSession, type Sandbox } from './mirror-fixture.js';
import { fileEntry, reassemble, requireManifest } from './sync-bucket-reader.js';

const ENV_FILE = join(homedir(), '.config', 'claudescope-r2-test.env');
const enabled = process.env.CLAUDESCOPE_R2_LIVE === '1' && existsSync(ENV_FILE);

describe.skipIf(!enabled)('sync push against live R2', () => {
  let box: Sandbox;
  let client: import('../src/sync/s3.js').S3Client | undefined;
  let machineId: string | undefined;
  let keys: import('../src/sync/envelope.js').SyncKeys;
  let target: { endpoint: string; bucket: string };
  let mods: {
    reindex: typeof import('../src/data/index.js').reindex;
    closeConnection: typeof import('../src/db/duckdb.js').closeConnection;
    pushOnce: typeof import('../src/sync/upload.js').pushOnce;
    machinePrefix: typeof import('../src/sync/format.js').machinePrefix;
  };

  /** Every object under this machine's prefix, keyed like the fake's store, for the bucket reader. */
  async function download(): Promise<Map<string, FakeObject>> {
    const objects = new Map<string, FakeObject>();
    for await (const page of client!.listObjects(mods.machinePrefix(machineId!))) {
      for (const o of page.objects) {
        const got = await client!.getObject(o.key);
        if (got.status === 'ok') objects.set(o.key, { body: Buffer.from(got.body), etag: got.etag });
      }
    }
    return objects;
  }

  beforeAll(async () => {
    box = sandboxEnv('claudescope-r2-upload-');
    const { reindex } = await import('../src/data/index.js');
    const { closeConnection } = await import('../src/db/duckdb.js');
    const { pushOnce } = await import('../src/sync/upload.js');
    const { machinePrefix } = await import('../src/sync/format.js');
    const { S3Client } = await import('../src/sync/s3.js');
    const { deriveKeys } = await import('../src/sync/envelope.js');
    const { localMachine } = await import('../src/machine.js');
    mods = { reindex, closeConnection, pushOnce, machinePrefix };

    const env = parseEnv(readFileSync(ENV_FILE, 'utf8'));
    target = { endpoint: env.R2_ENDPOINT ?? '', bucket: env.R2_BUCKET ?? '' };
    client = new S3Client({
      endpoint: target.endpoint,
      region: 'auto',
      bucket: target.bucket,
      accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
    });
    keys = await deriveKeys(randomBytes(24).toString('base64'), {
      kdf: 'scrypt',
      N: 2 ** 15,
      r: 8,
      p: 1,
      salt: randomBytes(16).toString('base64'),
    });
    machineId = localMachine().id;
  }, 60_000);

  // Runs after a failed test too: nothing of this run stays in the bucket.
  afterAll(async () => {
    try {
      if (client && machineId) {
        const listed: string[] = [];
        for await (const page of client.listObjects(mods.machinePrefix(machineId))) {
          listed.push(...page.objects.map((o) => o.key));
        }
        for (const key of listed) await client.deleteObject(key).catch(() => undefined);
      }
    } finally {
      await mods?.closeConnection();
      if (box) rmSync(box.work, { recursive: true, force: true });
    }
  }, 120_000);

  it('pushes a session, reads it back byte-exact, and uploads only the appended tail', async () => {
    const sessionId = randomUUID();
    const cwd = `/tmp/r2-live-${randomBytes(4).toString('hex')}`;
    const path = writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId, cwd });
    const relPath = relative(box.localRoots['claude-code'], path).split(sep).join('/');
    await mods.reindex();
    const push = () => mods.pushOnce({ client: client!, keys, target, projects: [cwd] });

    expect(await push()).toMatchObject({ status: 'pushed', seq: 1, filesUploaded: 1, segmentsUploaded: 1 });
    let objects = await download();
    const first = fileEntry(requireManifest(objects, keys, machineId!), relPath);
    expect(reassemble(objects, keys, machineId!, first).equals(readFileSync(path))).toBe(true);

    appendFileSync(
      path,
      jsonl([
        {
          type: 'user',
          sessionId,
          cwd,
          isSidechain: false,
          uuid: `${sessionId}-u2`,
          parentUuid: `${sessionId}-a1`,
          timestamp: '2026-06-01T10:01:00.000Z',
          message: { role: 'user', content: 'follow-up' },
        },
      ]),
    );

    expect(await push()).toMatchObject({ status: 'pushed', seq: 2, filesUploaded: 1, segmentsUploaded: 1 });
    objects = await download();
    const second = fileEntry(requireManifest(objects, keys, machineId!), relPath);
    expect(second.segments).toHaveLength(2);
    expect(second.segments[0]).toEqual(first.segments[0]);
    expect(reassemble(objects, keys, machineId!, second).equals(readFileSync(path))).toBe(true);
  }, 120_000);
});
