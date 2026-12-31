import { inspect } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  ClockSkewError,
  S3Client,
  S3Error,
  encodeKeyPath,
  parseListResult,
  sha256Hex,
  signRequest,
} from '../src/sync/s3.js';
import { startFakeS3, type DropPoint, type FakeS3 } from './fake-s3.js';

const AWS_EXAMPLE = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
};
const AWS_EXAMPLE_DATE = new Date('2013-05-24T00:00:00Z');
const AWS_EXAMPLE_HOST = 'examplebucket.s3.amazonaws.com';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('SigV4 signer (AWS published examples)', () => {
  it('GET object with a Range header', () => {
    const signed = signRequest(
      {
        method: 'GET',
        host: AWS_EXAMPLE_HOST,
        path: '/test.txt',
        headers: { Range: 'bytes=0-9' },
        payloadHash: sha256Hex(new Uint8Array()),
      },
      AWS_EXAMPLE,
      AWS_EXAMPLE_DATE,
    );
    expect(signed.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    expect(signed.headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(signed.headers.host).toBeUndefined();
  });

  it('PUT object whose key needs encoding ($)', () => {
    const body = 'Welcome to Amazon S3.';
    expect(sha256Hex(body)).toBe('44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072');
    const signed = signRequest(
      {
        method: 'PUT',
        host: AWS_EXAMPLE_HOST,
        path: `/${encodeKeyPath('test$file.text')}`,
        headers: { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
        payloadHash: sha256Hex(body),
      },
      AWS_EXAMPLE,
      AWS_EXAMPLE_DATE,
    );
    expect(signed.signature).toBe('98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
  });

  it('GET bucket lifecycle (a valueless query parameter)', () => {
    const signed = signRequest(
      { method: 'GET', host: AWS_EXAMPLE_HOST, path: '/', query: [['lifecycle', '']], payloadHash: EMPTY_SHA256 },
      AWS_EXAMPLE,
      AWS_EXAMPLE_DATE,
    );
    expect(signed.signature).toBe('fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
  });

  it('GET bucket (list objects), query given out of order', () => {
    const signed = signRequest(
      {
        method: 'GET',
        host: AWS_EXAMPLE_HOST,
        path: '/',
        query: [
          ['prefix', 'J'],
          ['max-keys', '2'],
        ],
        payloadHash: EMPTY_SHA256,
      },
      AWS_EXAMPLE,
      AWS_EXAMPLE_DATE,
    );
    expect(signed.signature).toBe('34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });
});

describe('S3Client URL styles', () => {
  function capture(config: { endpoint: string; region: string; bucket: string; pathStyle?: boolean }) {
    const urls: string[] = [];
    const auth: string[] = [];
    const client = new S3Client(
      { ...config, accessKeyId: 'AK', secretAccessKey: 'SK' },
      {
        fetch: (async (url: string, init: RequestInit) => {
          urls.push(url);
          auth.push((init.headers as Record<string, string>).authorization ?? '');
          return new Response(null, { status: 404 });
        }) as typeof fetch,
      },
    );
    return { client, urls, auth };
  }

  it('R2: path-style by default, region auto', async () => {
    const { client, urls, auth } = capture({
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'bkt',
    });
    await client.headObject('v1/a b');
    expect(urls[0]).toBe('https://acct.r2.cloudflarestorage.com/bkt/v1/a%20b');
    expect(auth[0]).toMatch(/Credential=AK\/\d{8}\/auto\/s3\/aws4_request/);
  });

  it('virtual-host style puts the bucket in the host', async () => {
    const { client, urls } = capture({
      endpoint: 'https://s3.amazonaws.com',
      region: 'us-east-1',
      bucket: 'examplebucket',
      pathStyle: false,
    });
    await client.headObject('test.txt');
    expect(urls[0]).toBe('https://examplebucket.s3.amazonaws.com/test.txt');
  });

  it('a dotted bucket name over https stays path-style (TLS wildcard covers one label)', async () => {
    const { client, urls } = capture({
      endpoint: 'https://s3.amazonaws.com',
      region: 'us-east-1',
      bucket: 'my.bucket',
      pathStyle: false,
    });
    await client.headObject('k');
    expect(urls[0]).toBe('https://s3.amazonaws.com/my.bucket/k');
  });

  it('rejects bucket names S3 would not accept', () => {
    for (const bucket of ['', 'ab', 'Upper', 'a_b', '-ab', 'ab-', 'a..b', 'x'.repeat(64), 'a/b']) {
      expect(
        () => new S3Client({ endpoint: 'https://e.example', region: 'auto', bucket, accessKeyId: 'a', secretAccessKey: 's' }),
        bucket,
      ).toThrow(/bucket name/);
    }
  });
});

describe('S3Client against hostile or broken responses', () => {
  const xmlPage = (body: string) =>
    `<?xml version="1.0"?><ListBucketResult><Name>bkt</Name><Prefix></Prefix>${body}</ListBucketResult>`;
  function clientReturning(respond: () => Response): S3Client {
    return new S3Client(
      { endpoint: 'https://e.example', region: 'auto', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' },
      { fetch: (async () => respond()) as unknown as typeof fetch },
    );
  }
  async function drain(client: S3Client): Promise<number> {
    let pages = 0;
    for await (const _ of client.listObjects('')) if (++pages > 5) break;
    return pages;
  }

  it('parses a 1 MB hostile list body in linear time', () => {
    for (const body of ['<Contents><Key>'.repeat(70_000), '<Contents>'.repeat(100_000), '<Key>x'.repeat(170_000)]) {
      const started = performance.now();
      parseListResult(xmlPage(body));
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it('rejects list entries without a Key or with a non-integer Size', () => {
    const thrown = (xml: string) => {
      try {
        parseListResult(xmlPage(xml));
      } catch (err) {
        return err;
      }
      return undefined;
    };
    expect(thrown('<Contents><Size>1</Size></Contents>')).toMatchObject({ code: 'InvalidResponse' });
    for (const size of ['', '-1', '1.5', 'NaN', '1e3']) {
      expect(thrown(`<Contents><Key>k</Key><Size>${size}</Size></Contents>`), size).toMatchObject({
        code: 'InvalidResponse',
      });
    }
  });

  it('leaves out-of-range character references undecoded instead of throwing', () => {
    const page = parseListResult(xmlPage('<Contents><Key>a&#x110000;b&#x41;&amp;</Key><Size>1</Size></Contents>'));
    expect(page.objects[0]?.key).toBe('a&#x110000;bA&');
  });

  it('a truncated page without a continuation token, or repeating the last one, ends the listing with an error', async () => {
    const noToken = clientReturning(() => new Response(xmlPage('<IsTruncated>true</IsTruncated>')));
    await expect(drain(noToken)).rejects.toMatchObject({ code: 'InvalidResponse' });
    const sameToken = clientReturning(
      () => new Response(xmlPage('<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken>')),
    );
    await expect(drain(sameToken)).rejects.toMatchObject({ code: 'InvalidResponse' });
    let call = 0;
    const cycle = clientReturning(() => {
      const next = ['a', 'b'][call++ % 2];
      return new Response(xmlPage(`<IsTruncated>true</IsTruncated><NextContinuationToken>${next}</NextContinuationToken>`));
    });
    await expect(drain(cycle)).rejects.toMatchObject({ code: 'InvalidResponse' });
  });

  it('a HEAD without a usable Content-Length is an invalid response', async () => {
    for (const length of [undefined, 'abc', '-1']) {
      const client = clientReturning(() => {
        const headers = new Headers({ etag: '"e"' });
        if (length !== undefined) headers.set('content-length', length);
        return new Response(null, { status: 200, headers });
      });
      await expect(client.headObject('k'), String(length)).rejects.toMatchObject({ code: 'InvalidResponse' });
    }
  });

  it('a body over maxBytes is refused while streaming, even without a Content-Length', async () => {
    const chunk = new Uint8Array(64 * 1024);
    const client = clientReturning(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(chunk);
            },
          }),
        ),
    );
    await expect(client.getObject('k', { maxBytes: 1024 * 1024 })).rejects.toMatchObject({ code: 'ResponseTooLarge' });
  });
});

describe('S3Client against the fake S3', () => {
  let s3: FakeS3;
  let client: S3Client;
  const bytes = (s: string) => new TextEncoder().encode(s);
  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  function clientFor({
    endpoint = s3.endpoint,
    secretAccessKey = s3.secretAccessKey,
    ...options
  }: { endpoint?: string; secretAccessKey?: string; now?: () => Date; fetch?: typeof fetch } = {}): S3Client {
    return new S3Client(
      {
        endpoint,
        region: s3.region,
        bucket: s3.bucket,
        accessKeyId: s3.accessKeyId,
        secretAccessKey,
      },
      options,
    );
  }

  beforeEach(async () => {
    s3 = await startFakeS3();
    client = clientFor();
  });
  afterEach(() => s3.close());

  it('put, get, head, delete round trip', async () => {
    const put = await client.putObject('v1/x', bytes('hello'));
    expect(put.status).toBe('ok');
    const got = await client.getObject('v1/x');
    expect(got.status === 'ok' && text(got.body)).toBe('hello');
    expect(await client.headObject('v1/x')).toEqual({ status: 'ok', etag: (put as { etag: string }).etag, size: 5 });
    await client.deleteObject('v1/x');
    await client.deleteObject('v1/x');
    expect(await client.getObject('v1/x')).toEqual({ status: 'not-found' });
    expect(await client.headObject('v1/x')).toEqual({ status: 'not-found' });
  });

  it('a conditional put never overwrites and reports exists', async () => {
    expect((await client.putObject('k', bytes('first'), { ifNoneMatch: '*' })).status).toBe('ok');
    expect(await client.putObject('k', bytes('second'), { ifNoneMatch: '*' })).toEqual({ status: 'exists' });
    expect(s3.objects.get('k')?.body.toString()).toBe('first');
  });

  it('a conditional get with the current etag is not-modified, a stale one returns the body', async () => {
    const put = await client.putObject('m', bytes('v1'));
    const etag = (put as { etag: string }).etag;
    expect(await client.getObject('m', { ifNoneMatch: etag })).toEqual({ status: 'not-modified' });
    await client.putObject('m', bytes('v2'));
    const got = await client.getObject('m', { ifNoneMatch: etag });
    expect(got.status === 'ok' && text(got.body)).toBe('v2');
  });

  it('keys with spaces, unicode and reserved characters round-trip and list back verbatim', async () => {
    const keys = ['v1/a b/c d.txt', 'v1/ünï/日本語 ✓', "v1/x+y=z&q?%!'()*~$@,;:"];
    for (const key of keys) await client.putObject(key, bytes(key));
    for (const key of keys) {
      const got = await client.getObject(key);
      expect(got.status === 'ok' && text(got.body)).toBe(key);
    }
    const listed: string[] = [];
    for await (const page of client.listObjects('v1/')) listed.push(...page.objects.map((o) => o.key));
    expect(listed.sort()).toEqual([...keys].sort());
    for (const key of keys) {
      const prefix = key.slice(0, -1);
      const under: string[] = [];
      for await (const page of client.listObjects(prefix)) under.push(...page.objects.map((o) => o.key));
      expect(under, prefix).toEqual([key]);
    }
  });

  it('lists across pages with continuation tokens, and groups by delimiter', async () => {
    for (const m of ['m1', 'm2', 'm3']) {
      for (let i = 0; i < 3; i++) await client.putObject(`v1/machines/${m}/seg/${i}`, bytes(`${m}${i}`));
    }
    await client.putObject('v1/bucket.json', bytes('{}'));

    const pages: { keys: string[]; prefixes: string[] }[] = [];
    for await (const page of client.listObjects('v1/machines/', { maxKeys: 4 })) {
      pages.push({ keys: page.objects.map((o) => o.key), prefixes: page.commonPrefixes });
    }
    expect(pages.map((p) => p.keys.length)).toEqual([4, 4, 1]);
    expect(pages.flatMap((p) => p.keys)).toHaveLength(9);
    const first = s3.objects.get('v1/machines/m1/seg/0')!;
    const listedEtag = await (async () => {
      for await (const page of client.listObjects('v1/machines/m1/seg/0')) return page.objects[0]?.etag;
    })();
    expect(listedEtag).toBe(first.etag);

    const prefixes: string[] = [];
    for await (const page of client.listObjects('v1/machines/', { delimiter: '/', maxKeys: 2 })) {
      expect(page.objects).toEqual([]);
      prefixes.push(...page.commonPrefixes);
    }
    expect(prefixes).toEqual(['v1/machines/m1/', 'v1/machines/m2/', 'v1/machines/m3/']);
  });

  it('a skewed clock surfaces as a ClockSkewError, also on a body-less HEAD', async () => {
    const skewed = clientFor({ now: () => new Date(Date.now() - 20 * 60 * 1000) });
    const err = await skewed.getObject('k').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClockSkewError);
    expect((err as ClockSkewError).code).toBe('RequestTimeTooSkewed');
    expect((err as Error).message).toMatch(/clock/);
    await expect(skewed.headObject('k')).rejects.toBeInstanceOf(ClockSkewError);
  });

  it('error bodies are read with a small bound of their own, and the server message is capped', async () => {
    await client.putObject('k', bytes('0123456789'));
    s3.failNext({ status: 500, code: 'InternalError', message: 'x'.repeat(5000) });
    const err = (await client.getObject('k', { maxBytes: 64 }).catch((e: unknown) => e)) as S3Error;
    expect(err).toMatchObject({ status: 500, code: 'InternalError' });
    expect(err.message.length).toBeLessThan(500);
    expect(await client.getObject('missing', { maxBytes: 8 })).toEqual({ status: 'not-found' });
  });

  it('a 409 on a conditional put (concurrent conditional write) reads as exists', async () => {
    s3.failNext({ status: 409, code: 'ConditionalRequestConflict' }, (r) => r.method === 'PUT');
    expect(await client.putObject('k', bytes('x'), { ifNoneMatch: '*' })).toEqual({ status: 'exists' });
  });

  it('an object over maxBytes is refused by its Content-Length', async () => {
    await client.putObject('big', new Uint8Array(4096));
    await expect(client.getObject('big', { maxBytes: 4095 })).rejects.toMatchObject({ code: 'ResponseTooLarge' });
    expect((await client.getObject('big', { maxBytes: 4096 })).status).toBe('ok');
  });

  it('a body that stalls mid-transfer times out as a NetworkError', async () => {
    await client.putObject('slow', new Uint8Array(100_000));
    s3.stallNext((r) => r.key === 'slow');
    const err = await client.getObject('slow', { timeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect(err).toMatchObject({ status: 0, code: 'NetworkError' });
  });

  it('a stalled body still times out when a garbage collection runs during the stall', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    await client.putObject('slow', new Uint8Array(100_000));
    s3.stallNext((r) => r.key === 'slow');
    // Repeated, because the moment the first half has reached the client is not observable from here.
    const collecting = setInterval(gc, 50);
    onTestFinished(() => clearInterval(collecting));
    const err = await client.getObject('slow', { timeoutMs: 1_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect(err).toMatchObject({ status: 0, code: 'NetworkError' });
  }, 5_000);

  it.each<DropPoint>(['before', 'after'])(
    'a connection dropped once, %s the request took effect, is invisible to the caller',
    async (point) => {
      const etag = ((await client.putObject('k', bytes('v1'))) as { etag: string }).etag;
      const list = async () => {
        const keys: string[] = [];
        for await (const page of client.listObjects('')) keys.push(...page.objects.map((o) => o.key));
        return keys;
      };
      const calls: [name: string, call: () => Promise<unknown>, expected: unknown][] = [
        ['get', () => client.getObject('k'), { status: 'ok', etag, body: Buffer.from('v1') }],
        ['conditional get', () => client.getObject('k', { ifNoneMatch: etag }), { status: 'not-modified' }],
        ['head', () => client.headObject('k'), { status: 'ok', etag, size: 2 }],
        ['list', list, ['k']],
        ['put', () => client.putObject('k', bytes('v1')), { status: 'ok', etag }],
        ['delete', () => client.deleteObject('k'), undefined],
      ];
      for (const [name, call, expected] of calls) {
        s3.requests.length = 0;
        s3.dropNext(point);
        expect(await call(), name).toEqual(expected);
        expect(s3.requests, name).toHaveLength(2);
      }
      expect(s3.objects.has('k')).toBe(false);
    },
  );

  it('a second drop in a row is a NetworkError, without a third attempt', async () => {
    s3.dropNext('before');
    s3.dropNext('before');
    const err = await client.putObject('k', bytes('x')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect(err).toMatchObject({ status: 0, code: 'NetworkError' });
    expect(s3.requests).toHaveLength(2);
  });

  it.each<[DropPoint, string | undefined]>([
    ['before', undefined],
    ['after', 'mine'],
  ])('a conditional put dropped %s it took effect is not repeated, and never reads as exists', async (point, stored) => {
    s3.dropNext(point);
    const err = await client.putObject('k', bytes('mine'), { ifNoneMatch: '*' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect(err).toMatchObject({ status: 0, code: 'NetworkError' });
    expect(s3.requests).toHaveLength(1);
    expect(s3.objects.get('k')?.body.toString()).toBe(stored);
  });

  it('an error status, a timeout and a refused connection are not repeated', async () => {
    let attempts = 0;
    const counting: typeof fetch = (input, init) => {
      attempts++;
      return fetch(input, init);
    };
    const attemptsOf = async (c: S3Client, timeoutMs: number, expected: object) => {
      attempts = 0;
      await expect(c.getObject('k', { timeoutMs })).rejects.toMatchObject(expected);
      return attempts;
    };
    const counted = clientFor({ fetch: counting });

    s3.failNext({ status: 503, code: 'SlowDown' });
    expect(await attemptsOf(counted, 10_000, { status: 503, code: 'SlowDown' })).toBe(1);

    s3.onRequest = () => new Promise(() => undefined);
    expect(await attemptsOf(counted, 200, { status: 0, code: 'NetworkError' })).toBe(1);

    const refused = clientFor({ endpoint: 'http://127.0.0.1:1', fetch: counting });
    expect(await attemptsOf(refused, 1_000, { status: 0, code: 'NetworkError' })).toBe(1);
  });

  it('the timeout covers both attempts together', async () => {
    await client.putObject('k', bytes('x'));
    // Each attempt alone fits into the timeout, the two together do not.
    s3.onRequest = () => new Promise((resolve) => setTimeout(resolve, 300));
    s3.dropNext('before');
    await expect(client.getObject('k', { timeoutMs: 450 })).rejects.toMatchObject({ status: 0, code: 'NetworkError' });
  });

  it('a missing bucket is an error, never an absent object', async () => {
    const other = new S3Client({
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: 'nope',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    });
    await expect(other.getObject('k')).rejects.toMatchObject({ status: 404, code: 'NoSuchBucket' });
    await expect(other.deleteObject('k')).rejects.toMatchObject({ code: 'NoSuchBucket' });
  });

  it('errors carry status and code but never the secret or the Authorization header', async () => {
    const wrongSecret = 'wrong-secret-SHOULD-NOT-LEAK';
    const errs: unknown[] = [];
    errs.push(await clientFor({ secretAccessKey: wrongSecret }).getObject('k').catch((e: unknown) => e));
    s3.failNext({ status: 500, code: 'InternalError', message: 'boom' });
    errs.push(await client.putObject('k', bytes('x')).catch((e: unknown) => e));
    errs.push(
      await new S3Client(
        { endpoint: 'http://127.0.0.1:1', region: 'auto', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: wrongSecret },
        { timeoutMs: 2000 },
      )
        .headObject('k')
        .catch((e: unknown) => e),
    );

    expect(errs[0]).toMatchObject({ status: 403, code: 'SignatureDoesNotMatch' });
    expect(errs[1]).toMatchObject({ status: 500, code: 'InternalError' });
    expect(errs[2]).toMatchObject({ status: 0, code: 'NetworkError' });
    for (const err of errs) {
      expect(err).toBeInstanceOf(S3Error);
      const dump = `${String(err)}\n${(err as Error).stack}\n${inspect(err, { depth: 5, showHidden: true })}\n${JSON.stringify(err)}`;
      for (const secret of [wrongSecret, s3.secretAccessKey, 'AWS4-HMAC-SHA256', 'Signature=']) {
        expect(dump).not.toContain(secret);
      }
    }
  });
});
