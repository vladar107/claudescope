/**
 * In-process fake S3 server for sync tests: path-style requests on
 * 127.0.0.1 with an ephemeral port, objects in a Map.
 *
 * Covers what the sync client uses — PUT/GET/HEAD/DELETE with If-None-Match,
 * ListObjectsV2 with prefix, delimiter, max-keys and continuation tokens. Each
 * request's SigV4 signature is checked by a verifier written here, separately
 * from the client's signer: it re-encodes the decoded path and query itself,
 * so a key or query value the client under-encodes fails. It shares the
 * client's reading of the SigV4 spec, so the AWS vectors in sync-s3.test.ts
 * remain the check on the algorithm. The body hash and a 15-minute clock-skew
 * window are checked too.
 *
 * Fault injection: `failNext` answers one request with an S3 error,
 * `stallNext` sends headers and half the body of one GET and then hangs,
 * `ignoreIfNoneMatch` makes conditional PUTs overwrite (a non-conforming
 * provider), and `onRequest` runs before each request is served.
 */

import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeObject {
  body: Buffer;
  etag: string;
}

export interface FakeRequest {
  method: string;
  /** Decoded object key; undefined for bucket-level requests (list). */
  key: string | undefined;
  query: Record<string, string>;
}

export interface InjectedError {
  status: number;
  code: string;
  message?: string;
}

export interface FakeS3 {
  /** Endpoint for `S3Config.endpoint` (path-style). */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  objects: Map<string, FakeObject>;
  /** Every request received, in order. */
  requests: FakeRequest[];
  /** Answer the next request matching `match` (default: any) with this error. */
  failNext(error: InjectedError, match?: (req: FakeRequest) => boolean): void;
  /** The next GET of an existing object matching `match` sends half its body, then hangs. */
  stallNext(match?: (req: FakeRequest) => boolean): void;
  /** When true, `If-None-Match: *` on PUT is ignored and the object overwritten. */
  ignoreIfNoneMatch: boolean;
  /**
   * Called with each authenticated request before it is served, e.g. to land
   * a racing write. A returned promise holds the request until it settles.
   */
  onRequest: ((req: FakeRequest) => void | Promise<void>) | undefined;
  close(): Promise<void>;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

const MAX_SKEW_MS = 15 * 60 * 1000;

function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' }[c]};`);
}

function errorXml(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message><RequestId>FAKE</RequestId></Error>`;
}

/** RFC 3986 encoding of each UTF-8 byte, written independently of the client's encoder. */
function strictEncode(segment: string): string {
  let out = '';
  for (const byte of Buffer.from(segment, 'utf8')) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-_.~]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startFakeS3(
  opts: { bucket?: string; region?: string; accessKeyId?: string; secretAccessKey?: string } = {},
): Promise<FakeS3> {
  const bucket = opts.bucket ?? 'sync-test';
  const region = opts.region ?? 'auto';
  const accessKeyId = opts.accessKeyId ?? 'FAKEACCESSKEY';
  const secretAccessKey = opts.secretAccessKey ?? 'fake-secret-key-do-not-leak';
  const objects = new Map<string, FakeObject>();
  const requests: FakeRequest[] = [];
  const injected: { error: InjectedError; match: (req: FakeRequest) => boolean }[] = [];
  const stalls: ((req: FakeRequest) => boolean)[] = [];

  function sendError(res: ServerResponse, status: number, code: string, message: string, head = false): void {
    res.writeHead(status, { 'content-type': 'application/xml' });
    res.end(head ? undefined : errorXml(code, message));
  }

  /** Recompute the signature from what actually arrived on the wire. */
  function verifySignature(req: IncomingMessage, rawPath: string, rawQuery: string, now: Date): string | null {
    const auth = req.headers.authorization ?? '';
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
    if (!m) return 'AccessDenied';
    const [, keyId, day, signedRegion, signedHeaders, signature] = m as unknown as string[];
    if (keyId !== accessKeyId) return 'InvalidAccessKeyId';
    if (signedRegion !== region) return 'AuthorizationHeaderMalformed';
    const names = signedHeaders!.split(';');
    for (const required of ['host', 'x-amz-content-sha256', 'x-amz-date']) {
      if (!names.includes(required)) return 'AccessDenied';
    }
    const canonicalHeaders: string[] = [];
    for (const name of names) {
      const value = req.headers[name];
      if (typeof value !== 'string') return 'SignatureDoesNotMatch';
      canonicalHeaders.push(`${name}:${value.trim().replace(/\s+/g, ' ')}\n`);
    }
    const canonicalPath = rawPath
      .split('/')
      .map((seg) => strictEncode(decodeURIComponent(seg)))
      .join('/');
    const canonicalQuery = (rawQuery ? rawQuery.split('&') : [])
      .map((pair) => {
        const [k = '', v = ''] = pair.split('=');
        return [strictEncode(decodeURIComponent(k)), strictEncode(decodeURIComponent(v))] as const;
      })
      .sort(([ak, av], [bk, bv]) => (ak !== bk ? (ak < bk ? -1 : 1) : av < bv ? -1 : av > bv ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const canonicalRequest = [
      req.method ?? 'GET',
      canonicalPath,
      canonicalQuery,
      canonicalHeaders.join(''),
      signedHeaders,
      String(req.headers['x-amz-content-sha256'] ?? ''),
    ].join('\n');
    const amzDate = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
    const scope = `${day}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    let key = hmac(`AWS4${secretAccessKey}`, day!);
    for (const part of [region, 's3', 'aws4_request']) key = hmac(key, part);
    return hmac(key, stringToSign).toString('hex') === signature ? null : 'SignatureDoesNotMatch';
  }

  function list(res: ServerResponse, q: Record<string, string>): void {
    const prefix = q.prefix ?? '';
    const delimiter = q.delimiter ?? '';
    const maxKeys = q['max-keys'] !== undefined ? Number(q['max-keys']) : 1000;
    const after = q['continuation-token'] ? Buffer.from(q['continuation-token'], 'base64').toString('utf8') : undefined;

    const entries: { name: string; prefix: boolean }[] = [];
    const seenPrefixes = new Set<string>();
    for (const key of [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()) {
      const idx = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (idx >= 0) {
        const cp = key.slice(0, idx + delimiter.length);
        if (!seenPrefixes.has(cp)) {
          seenPrefixes.add(cp);
          entries.push({ name: cp, prefix: true });
        }
      } else {
        entries.push({ name: key, prefix: false });
      }
    }
    const remaining = entries.filter((e) => after === undefined || e.name > after);
    const page = remaining.slice(0, maxKeys);
    const truncated = remaining.length > page.length;
    const last = page[page.length - 1];

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">';
    xml += `<Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>`;
    xml += `<MaxKeys>${maxKeys}</MaxKeys>${delimiter ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : ''}`;
    xml += `<IsTruncated>${truncated}</IsTruncated>`;
    if (truncated && last) {
      xml += `<NextContinuationToken>${Buffer.from(last.name, 'utf8').toString('base64')}</NextContinuationToken>`;
    }
    for (const e of page) {
      if (e.prefix) continue;
      const obj = objects.get(e.name)!;
      xml += `<Contents><Key>${xmlEscape(e.name)}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>`;
      xml += `<ETag>${xmlEscape(obj.etag)}</ETag><Size>${obj.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
    }
    for (const e of page) {
      if (e.prefix) xml += `<CommonPrefixes><Prefix>${xmlEscape(e.name)}</Prefix></CommonPrefixes>`;
    }
    xml += '</ListBucketResult>';
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(xml);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const head = method === 'HEAD';
    const body = await readBody(req);
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';
    const query: Record<string, string> = {};
    for (const pair of rawQuery ? rawQuery.split('&') : []) {
      const [k = '', v = ''] = pair.split('=');
      query[decodeURIComponent(k)] = decodeURIComponent(v);
    }

    const [, rawBucket = '', ...rawKey] = rawPath.split('/');
    const key = rawKey.length > 0 ? decodeURIComponent(rawKey.join('/')) : undefined;
    const record: FakeRequest = { method, key, query };
    requests.push(record);

    const amzDate = String(req.headers['x-amz-date'] ?? '');
    const now = new Date(amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
    if (Number.isNaN(now.getTime())) return sendError(res, 403, 'AccessDenied', 'Missing x-amz-date', head);
    if (Math.abs(Date.now() - now.getTime()) > MAX_SKEW_MS) {
      return sendError(
        res,
        403,
        'RequestTimeTooSkewed',
        'The difference between the request time and the current time is too large.',
        head,
      );
    }
    const sigError = verifySignature(req, rawPath, rawQuery, now);
    if (sigError) return sendError(res, 403, sigError, 'The request signature we calculated does not match.', head);
    if (req.headers['x-amz-content-sha256'] !== sha256Hex(body)) {
      return sendError(res, 400, 'XAmzContentSHA256Mismatch', 'The provided x-amz-content-sha256 header does not match.', head);
    }

    const hold = fake.onRequest?.(record);
    if (hold) await hold;
    const injectedIdx = injected.findIndex((i) => i.match(record));
    if (injectedIdx >= 0) {
      const { error } = injected.splice(injectedIdx, 1)[0]!;
      return sendError(res, error.status, error.code, error.message ?? error.code, head);
    }

    if (decodeURIComponent(rawBucket) !== bucket) {
      return sendError(res, 404, 'NoSuchBucket', 'The specified bucket does not exist', head);
    }

    if (key === undefined || key === '') {
      if (method === 'GET' && query['list-type'] === '2') return list(res, query);
      return sendError(res, 400, 'NotImplemented', 'Unsupported bucket operation', head);
    }

    const existing = objects.get(key);
    const ifNoneMatch = req.headers['if-none-match'];
    switch (method) {
      case 'PUT': {
        if (ifNoneMatch === '*' && existing && !fake.ignoreIfNoneMatch) {
          return sendError(res, 412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
        }
        const etag = `"${createHash('md5').update(body).digest('hex')}"`;
        objects.set(key, { body, etag });
        res.writeHead(200, { etag });
        res.end();
        return;
      }
      case 'GET':
      case 'HEAD': {
        if (!existing) return sendError(res, 404, 'NoSuchKey', 'The specified key does not exist.', head);
        if (ifNoneMatch !== undefined && (ifNoneMatch === '*' || ifNoneMatch === existing.etag)) {
          res.writeHead(304, { etag: existing.etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          etag: existing.etag,
          'content-length': String(existing.body.length),
          'content-type': 'application/octet-stream',
        });
        const stallIdx = head ? -1 : stalls.findIndex((match) => match(record));
        if (stallIdx >= 0) {
          stalls.splice(stallIdx, 1);
          res.write(existing.body.subarray(0, Math.floor(existing.body.length / 2)));
          return;
        }
        res.end(head ? undefined : existing.body);
        return;
      }
      case 'DELETE':
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      default:
        return sendError(res, 405, 'MethodNotAllowed', 'The specified method is not allowed');
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const fake: FakeS3 = {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    objects,
    requests,
    failNext(error, match = () => true) {
      injected.push({ error, match });
    },
    stallNext(match = () => true) {
      stalls.push(match);
    },
    ignoreIfNoneMatch: false,
    onRequest: undefined,
    close() {
      server.closeAllConnections();
      return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
  return fake;
}
