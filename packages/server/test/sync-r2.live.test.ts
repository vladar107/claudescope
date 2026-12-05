/**
 * Live S3 client check against a real R2 bucket. Opt-in: needs
 * CLAUDESCOPE_R2_LIVE=1 and ~/.config/claudescope-r2-test.env
 * (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY).
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { S3Client, type ListPage } from '../src/sync/s3.js';

const ENV_FILE = join(homedir(), '.config', 'claudescope-r2-test.env');
const enabled = process.env.CLAUDESCOPE_R2_LIVE === '1' && existsSync(ENV_FILE);

async function collect(pages: AsyncGenerator<ListPage>): Promise<ListPage[]> {
  const all: ListPage[] = [];
  for await (const page of pages) all.push(page);
  return all;
}

describe.skipIf(!enabled)('S3 client against live R2', () => {
  const prefix = `live-test/${randomBytes(8).toString('hex')}/`;
  const keys = [`${prefix}a/1`, `${prefix}b/2`];
  let client: S3Client | undefined;

  // Fallback for a run that failed before the test body deleted its objects.
  afterAll(async () => {
    if (!client) return;
    for (const key of keys) {
      await client.deleteObject(key).catch(() => undefined);
    }
  }, 60_000);

  it('puts, lists, gets, revalidates and deletes objects', async () => {
    const env = parseEnv(readFileSync(ENV_FILE, 'utf8'));
    client = new S3Client({
      endpoint: env.R2_ENDPOINT ?? '',
      region: 'auto',
      bucket: env.R2_BUCKET ?? '',
      accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
    });
    const payload = new TextEncoder().encode(`payload-${randomBytes(4).toString('hex')}`);

    await client.putObject(keys[0], payload);
    await client.putObject(keys[1], new TextEncoder().encode('other'));

    const pages = await collect(client.listObjects(prefix, { maxKeys: 1 }));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap((p) => p.objects.map((o) => o.key)).sort()).toEqual(keys);

    const grouped = await collect(client.listObjects(prefix, { delimiter: '/' }));
    expect(grouped.flatMap((p) => p.commonPrefixes).sort()).toEqual([`${prefix}a/`, `${prefix}b/`]);

    const got = await client.getObject(keys[0]);
    expect(got.status).toBe('ok');
    if (got.status !== 'ok') return;
    expect(Buffer.from(got.body).equals(Buffer.from(payload))).toBe(true);

    const again = await client.getObject(keys[0], { ifNoneMatch: got.etag });
    expect(again.status).toBe('not-modified');

    for (const key of keys) await client.deleteObject(key);
    expect(await client.headObject(keys[0])).toEqual({ status: 'not-found' });
    expect(await client.getObject(keys[1])).toEqual({ status: 'not-found' });
  }, 60_000);
});
