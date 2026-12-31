import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeS3, type DropPoint, type FakeS3 } from './fake-s3.js';
import { ELSEWHERE_SERVER, LOCAL_SERVER, OTHER_CA, OTHER_CA_SERVER, PRIVATE_CA } from './tls-fixture.js';

/** Stands in for the public authorities, none of which signs a certificate for a test server. */
const publicRoots = vi.hoisted((): { extra: string[] } => ({ extra: [] }));
vi.mock('node:tls', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:tls')>();
  return {
    ...mod,
    get rootCertificates() {
      return [...mod.rootCertificates, ...publicRoots.extra];
    },
  };
});

const work = mkdtempSync(join(tmpdir(), 'claudescope-sync-certificate-'));
const home = join(work, 'home');
process.env.CLAUDESCOPE_HOME = home;
mkdirSync(home, { recursive: true });

const settings = await import('../src/settings.js');
const config = await import('../src/sync/config.js');
const storages = await import('../src/sync/storages.js');
const { S3Client } = await import('../src/sync/s3.js');
const { caFetch } = await import('../src/sync/ca-fetch.js');
const { setupPassphrase } = await import('../src/sync/setup.js');
const { toSyncError } = await import('../src/sync/status.js');

const PASS = 'correct horse battery staple';
const CA_ENV = 'CLAUDESCOPE_SYNC_CA_FILE';
const fakes: FakeS3[] = [];

function clearEnv(): void {
  for (const def of settings.SETTING_DEFS) {
    if (def.envVar) delete process.env[def.envVar];
  }
  delete process.env[config.SYNC_SECRET_ENV_VAR];
}

beforeEach(() => {
  clearEnv();
  publicRoots.extra = [];
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  settings.resetSettingsCache();
});

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

afterAll(() => {
  clearEnv();
  rmSync(work, { recursive: true, force: true });
});

async function serve(tls = LOCAL_SERVER): Promise<FakeS3> {
  const fake = await startFakeS3({ tls, bucket: `certificate-${fakes.length}` });
  fakes.push(fake);
  return fake;
}

let fileCount = 0;

function pemFile(content: string): string {
  const path = join(work, `ca-${++fileCount}.crt`);
  writeFileSync(path, content);
  return path;
}

function connection(fake: FakeS3, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { endpoint: fake.endpoint, region: fake.region, bucket: fake.bucket, accessKeyId: fake.accessKeyId, ...extra };
}

function add(fake: FakeS3, caFile = ''): string {
  const result = storages.createStorage(connection(fake, { caFile }));
  if (!result.ok) throw new Error(JSON.stringify(result));
  config.saveSecretAccessKey(fake.secretAccessKey, result.id);
  return result.id;
}

const setUp = (id: string) => setupPassphrase({ passphrase: PASS, create: true }, id);
const refused = { error: 's3', syncError: { code: 'certificate', message: expect.any(String), at: expect.any(String) } };

describe('a storage with a private certificate authority', () => {
  it('is set up and used through its certificate file', async () => {
    const fake = await serve();
    const id = add(fake, pemFile(PRIVATE_CA));
    expect(await setUp(id)).toEqual({ status: 'created' });
    expect(config.syncReadiness(id)).toEqual([]);

    const { client } = config.syncClient(id)!;
    const body = randomBytes(3 * 1024 * 1024);
    const put = await client.putObject('v1/a b/ü.bin', body, { ifNoneMatch: '*' });
    if (put.status !== 'ok') throw new Error('not stored');
    expect(await client.putObject('v1/a b/ü.bin', body, { ifNoneMatch: '*' })).toEqual({ status: 'exists' });
    const got = await client.getObject('v1/a b/ü.bin');
    expect(got).toMatchObject({ status: 'ok', etag: put.etag });
    if (got.status === 'ok') expect(Buffer.from(got.body).equals(body)).toBe(true);
    expect(await client.getObject('v1/a b/ü.bin', { ifNoneMatch: put.etag })).toEqual({ status: 'not-modified' });
    expect(await client.headObject('v1/a b/ü.bin')).toEqual({ status: 'ok', etag: put.etag, size: body.length });
    const listed: string[] = [];
    for await (const page of client.listObjects('v1/a b/')) listed.push(...page.objects.map((o) => o.key));
    expect(listed).toEqual(['v1/a b/ü.bin']);
    await client.deleteObject('v1/a b/ü.bin');
    expect(await client.getObject('v1/a b/ü.bin')).toEqual({ status: 'not-found' });
  });

  it('is refused as a certificate error without the file, with another authority, and under another host name', async () => {
    const local = await serve();
    const elsewhere = await serve(ELSEWHERE_SERVER);
    const [without, wrongCa, wrongHost] = [
      add(local),
      storages.createStorage({ ...connection(local), bucket: 'other-bucket', caFile: pemFile(OTHER_CA) }),
      add(elsewhere, pemFile(PRIVATE_CA)),
    ];
    if (!wrongCa.ok) throw new Error('not created');
    config.saveSecretAccessKey(local.secretAccessKey, wrongCa.id);

    for (const id of [without, wrongCa.id, wrongHost]) expect(await setUp(id), id).toEqual(refused);
    expect([...local.requests, ...elsewhere.requests]).toEqual([]);
  });

  it('keeps the public authorities beside the file', async () => {
    publicRoots.extra = [OTHER_CA];
    const id = add(await serve(OTHER_CA_SERVER), pemFile(PRIVATE_CA));
    expect(await setUp(id)).toEqual({ status: 'created' });
  });

  it('accepts a bundle with text around the certificates and Windows line ends', async () => {
    const bundle = `# other\n${OTHER_CA}\n# ours\n${PRIVATE_CA}`.replace(/\n/g, '\r\n');
    const id = add(await serve(), pemFile(bundle));
    expect(await setUp(id)).toEqual({ status: 'created' });
  });

  it('uses the variable for the first storage only', async () => {
    const [first, second] = [await serve(), await serve()];
    process.env[CA_ENV] = pemFile(PRIVATE_CA);
    const ids = [add(first), add(second)];
    expect(ids[0]).toBe('default');
    expect(storages.syncStorage('default')?.caFile).toBe(process.env[CA_ENV]);
    expect(storages.envFieldsOf('default')).toEqual(['caFile']);
    expect(storages.syncStorage(ids[1]!)?.caFile).toBe('');

    expect(await setUp(ids[0]!)).toEqual({ status: 'created' });
    expect(await setUp(ids[1]!)).toEqual(refused);
  });
});

describe('the certificate file', () => {
  it('is refused on save when it holds no certificate that can be read', async () => {
    const fake = await serve();
    const broken = PRIVATE_CA.replace(/\n[A-Za-z0-9+/]{20}/, '\nAAAAAAAAAAAAAAAAAAAA');
    for (const caFile of [
      join(work, 'missing.crt'),
      work,
      pemFile(''),
      pemFile('not a certificate'),
      pemFile(LOCAL_SERVER.key),
      pemFile(broken),
      'relative/root.crt',
    ]) {
      expect(storages.createStorage(connection(fake, { caFile })), caFile).toEqual({
        ok: false,
        error: 'invalid-storage',
        fields: { caFile: expect.any(String) },
      });
    }
    expect(storages.syncStorages()).toEqual([]);
  });

  it('stops the storage when it is gone or damaged later, instead of connecting without it', async () => {
    publicRoots.extra = [OTHER_CA];
    const fake = await serve(OTHER_CA_SERVER);
    const path = pemFile(PRIVATE_CA);
    const id = add(fake, path);
    expect(await setUp(id)).toEqual({ status: 'created' });
    const before = fake.requests.length;

    for (const damage of [() => writeFileSync(path, PRIVATE_CA.slice(0, 200)), () => rmSync(path)]) {
      damage();
      expect(config.syncReadiness(id)).toEqual(['caFile']);
      expect(config.syncClient(id)).toBeNull();
      expect(await setUp(id)).toEqual({ error: 'not-configured' });
    }
    expect(fake.requests).toHaveLength(before);

    writeFileSync(path, PRIVATE_CA);
    expect(config.syncReadiness(id)).toEqual([]);
  });
});

describe('requests through a certificate file', () => {
  const clientOf = (fake: FakeS3, timeoutMs?: number) =>
    new S3Client(
      {
        endpoint: fake.endpoint,
        region: fake.region,
        bucket: fake.bucket,
        accessKeyId: fake.accessKeyId,
        secretAccessKey: fake.secretAccessKey,
      },
      { fetch: caFetch([PRIVATE_CA]), ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    );

  it('end at the timeout when a body stalls, and the next one works', async () => {
    const fake = await serve();
    const client = clientOf(fake, 1_000);
    await client.putObject('stalled', randomBytes(64 * 1024));
    fake.stallNext((r) => r.method === 'GET');
    const err = await client.getObject('stalled').then(
      () => null,
      (e: unknown) => e,
    );
    expect(toSyncError(err, new Date()).code).toBe('network');
    expect((await client.getObject('stalled')).status).toBe('ok');
  });

  it.each<[DropPoint, string | undefined]>([
    ['before', undefined],
    ['after', 'mine'],
  ])('are repeated once when dropped %s they took effect, except a conditional put', async (point, stored) => {
    const fake = await serve();
    const client = clientOf(fake);
    const { etag } = (await client.putObject('k', Buffer.from('v1'))) as { etag: string };

    for (const [name, call, expected] of [
      ['get', () => client.getObject('k'), { status: 'ok', etag, body: Buffer.from('v1') }],
      ['put', () => client.putObject('k', Buffer.from('v1')), { status: 'ok', etag }],
    ] as const) {
      fake.requests.length = 0;
      fake.dropNext(point);
      expect(await call(), name).toEqual(expected);
      expect(fake.requests, name).toHaveLength(2);
    }

    fake.requests.length = 0;
    fake.dropNext(point);
    await expect(client.putObject('new', Buffer.from('mine'), { ifNoneMatch: '*' })).rejects.toMatchObject({
      status: 0,
      code: 'NetworkError',
    });
    expect(fake.requests).toHaveLength(1);
    expect(fake.objects.get('new')?.body.toString()).toBe(stored);
  });

  it('report a server that is not there as a network error', async () => {
    const fake = await serve();
    const client = clientOf(fake);
    await fakes.splice(0)[0]!.close();
    const err = await client.headObject('x').then(
      () => null,
      (e: unknown) => e,
    );
    expect(toSyncError(err, new Date()).code).toBe('network');
  });

  it('do not follow a redirect with the signed headers', async () => {
    const target = await serve();
    const server = createServer(LOCAL_SERVER, (_req, res) => {
      res.writeHead(307, { location: `${target.endpoint}/${target.bucket}/x` });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = clientOf({ ...target, endpoint: `https://127.0.0.1:${(server.address() as AddressInfo).port}` });
      await expect(client.getObject('x')).rejects.toThrow();
      expect(target.requests).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
