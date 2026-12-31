import { createHash, createHmac } from 'node:crypto';
import { ENVELOPE_OVERHEAD } from './envelope.js';
import { MAX_SEGMENT_BYTES } from './format.js';

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  pathStyle?: boolean;
}

export interface S3ClientOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

export interface CallOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export type PutObjectResult = { status: 'ok'; etag: string } | { status: 'exists' };
export type GetObjectResult =
  | { status: 'ok'; body: Uint8Array; etag: string }
  | { status: 'not-modified' }
  | { status: 'not-found' };
export type HeadObjectResult = { status: 'ok'; etag: string; size: number } | { status: 'not-found' };

export interface S3Object {
  key: string;
  size: number;
  etag: string;
}

export interface ListPage {
  objects: S3Object[];
  commonPrefixes: string[];
}

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'S3Error';
  }
}

export class ClockSkewError extends S3Error {
  constructor(status: number) {
    super(
      status,
      'RequestTimeTooSkewed',
      "The storage server rejected the request because this machine's clock differs from the " +
        "server's by more than 15 minutes. Correct the system clock (enable automatic time sync) and retry.",
    );
    this.name = 'ClockSkewError';
  }
}

const ALGORITHM = 'AWS4-HMAC-SHA256';
const SERVICE = 's3';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_SMALL_MAX_BYTES = 1024 * 1024;
const DEFAULT_OBJECT_MAX_BYTES = MAX_SEGMENT_BYTES + ENVELOPE_OVERHEAD;
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;
const DROPPED_CONNECTION_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET']);
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export function isValidBucketName(name: string): boolean {
  return BUCKET_NAME_RE.test(name) && !name.includes('..');
}
const MAX_ERROR_TEXT = 300;
const EMPTY_BODY = new Uint8Array(0);

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Uint8Array | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeKeyPath(key: string): string {
  return key.split('/').map(uriEncode).join('/');
}

function canonicalQuery(query: readonly (readonly [string, string])[]): string {
  return query
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

export interface SignableRequest {
  method: string;
  host: string;
  path: string;
  query?: readonly (readonly [string, string])[];
  headers?: Record<string, string>;
  payloadHash: string;
}

export interface SigningCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export interface SignedRequest {
  headers: Record<string, string>;
  signature: string;
}

export function signRequest(req: SignableRequest, creds: SigningCredentials, now: Date): SignedRequest {
  const amzDate = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const day = amzDate.slice(0, 8);

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, ' ');
  }
  headers.host = req.host;
  headers['x-amz-date'] = amzDate;
  headers['x-amz-content-sha256'] = req.payloadHash;

  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    req.method,
    req.path,
    canonicalQuery(req.query ?? []),
    names.map((n) => `${n}:${headers[n]}\n`).join(''),
    signedHeaders,
    req.payloadHash,
  ].join('\n');

  const scope = `${day}/${creds.region}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, day);
  const kRegion = hmac(kDate, creds.region);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const send: Record<string, string> = { ...headers };
  delete send.host;
  send.authorization =
    `${ALGORITHM} Credential=${creds.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers: send, signature };
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const cp = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
      }
    }
  });
}

function xmlElements(xml: string, tag: string): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start < 0) break;
    const end = xml.indexOf(close, start + open.length);
    if (end < 0) break;
    out.push(xml.slice(start + open.length, end));
    at = end + close.length;
  }
  return out;
}

function xmlText(xml: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const start = xml.indexOf(open);
  if (start < 0) return undefined;
  const end = xml.indexOf(`</${tag}>`, start + open.length);
  return end < 0 ? undefined : decodeXmlEntities(xml.slice(start + open.length, end));
}

function invalidResponse(detail: string): S3Error {
  return new S3Error(200, 'InvalidResponse', `S3 returned an invalid response: ${detail}`);
}

export function parseListResult(xml: string): ListPage & {
  isTruncated: boolean;
  nextContinuationToken: string | undefined;
} {
  const commonPrefixes = xmlElements(xml, 'CommonPrefixes').map((block) => {
    const prefix = xmlText(block, 'Prefix');
    if (prefix === undefined) throw invalidResponse('CommonPrefixes entry without a Prefix');
    return prefix;
  });
  const objects = xmlElements(xml, 'Contents').map((block) => {
    const key = xmlText(block, 'Key');
    const size = xmlText(block, 'Size');
    if (key === undefined) throw invalidResponse('Contents entry without a Key');
    if (size === undefined || !/^\d+$/.test(size)) throw invalidResponse(`Contents entry with a bad Size`);
    return { key, size: Number(size), etag: xmlText(block, 'ETag') ?? '' };
  });
  return {
    objects,
    commonPrefixes,
    isTruncated: xmlText(xml, 'IsTruncated') === 'true',
    nextContinuationToken: xmlText(xml, 'NextContinuationToken'),
  };
}

interface RequestOptions extends CallOptions {
  query?: [string, string][];
  headers?: Record<string, string>;
  body?: Uint8Array;
}

interface Exchange {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export class S3Client {
  readonly #config: Readonly<S3Config>;
  readonly #endpoint: URL;
  readonly #pathStyle: boolean;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;

  constructor(config: S3Config, options: S3ClientOptions = {}) {
    const endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
      throw new Error(`S3 endpoint must be an http(s) URL: ${endpoint.protocol}`);
    }
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.pathname.replace(/\/+$/, '')) {
      throw new Error('S3 endpoint must be a bare origin, without a path, query, or credentials');
    }
    if (!isValidBucketName(config.bucket)) {
      throw new Error(
        `Invalid S3 bucket name ${JSON.stringify(config.bucket)}: ` +
          'use 3-63 lowercase letters, digits, dots, and hyphens',
      );
    }
    this.#config = { ...config };
    this.#endpoint = endpoint;
    this.#pathStyle =
      (config.pathStyle ?? true) || (endpoint.protocol === 'https:' && config.bucket.includes('.'));
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async putObject(
    key: string,
    body: Uint8Array,
    opts: { ifNoneMatch?: '*' } & CallOptions = {},
  ): Promise<PutObjectResult> {
    const headers: Record<string, string> = {};
    if (opts.ifNoneMatch) headers['if-none-match'] = opts.ifNoneMatch;
    const ex = await this.#exchange('PUT', key, { ...opts, headers, body });
    if ((ex.status === 412 || ex.status === 409) && opts.ifNoneMatch) return { status: 'exists' };
    if (!ok(ex)) throw this.#error(ex, 'PUT', key);
    return { status: 'ok', etag: ex.headers.get('etag') ?? '' };
  }

  async getObject(key: string, opts: { ifNoneMatch?: string } & CallOptions = {}): Promise<GetObjectResult> {
    const headers: Record<string, string> = {};
    if (opts.ifNoneMatch) headers['if-none-match'] = opts.ifNoneMatch;
    const ex = await this.#exchange('GET', key, {
      ...opts,
      headers,
      maxBytes: opts.maxBytes ?? DEFAULT_OBJECT_MAX_BYTES,
    });
    if (ex.status === 304) return { status: 'not-modified' };
    if (ex.status === 404) {
      const err = this.#error(ex, 'GET', key);
      if (err.code === 'NoSuchBucket') throw err;
      return { status: 'not-found' };
    }
    if (!ok(ex)) throw this.#error(ex, 'GET', key);
    return { status: 'ok', body: ex.body, etag: ex.headers.get('etag') ?? '' };
  }

  async headObject(key: string, opts: CallOptions = {}): Promise<HeadObjectResult> {
    const ex = await this.#exchange('HEAD', key, opts);
    if (ex.status === 404) return { status: 'not-found' };
    if (!ok(ex)) throw this.#error(ex, 'HEAD', key);
    const length = ex.headers.get('content-length') ?? '';
    if (!/^\d+$/.test(length)) throw invalidResponse(`HEAD ${key}: missing or bad Content-Length`);
    return { status: 'ok', etag: ex.headers.get('etag') ?? '', size: Number(length) };
  }

  async deleteObject(key: string, opts: CallOptions = {}): Promise<void> {
    const ex = await this.#exchange('DELETE', key, opts);
    if (ok(ex)) return;
    const err = this.#error(ex, 'DELETE', key);
    if (ex.status === 404 && err.code !== 'NoSuchBucket') return;
    throw err;
  }

  async *listObjects(
    prefix: string,
    opts: { delimiter?: string; maxKeys?: number } & CallOptions = {},
  ): AsyncGenerator<ListPage> {
    let token: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const query: [string, string][] = [
        ['list-type', '2'],
        ['prefix', prefix],
      ];
      if (opts.delimiter) query.push(['delimiter', opts.delimiter]);
      if (opts.maxKeys !== undefined) query.push(['max-keys', String(opts.maxKeys)]);
      if (token !== undefined) query.push(['continuation-token', token]);
      const ex = await this.#exchange('GET', undefined, { ...opts, query });
      if (!ok(ex)) throw this.#error(ex, 'LIST', prefix);
      const page = parseListResult(new TextDecoder().decode(ex.body));
      yield { objects: page.objects, commonPrefixes: page.commonPrefixes };
      if (!page.isTruncated) break;
      if (!page.nextContinuationToken) {
        throw invalidResponse(`LIST ${prefix}: truncated page without a continuation token`);
      }
      if (seen.has(page.nextContinuationToken)) {
        throw invalidResponse(`LIST ${prefix}: continuation token repeated`);
      }
      seen.add(page.nextContinuationToken);
      token = page.nextContinuationToken;
    }
  }

  #target(key: string | undefined): { host: string; path: string } {
    const bucket = this.#config.bucket;
    if (this.#pathStyle) {
      const base = `/${bucket}`;
      return { host: this.#endpoint.host, path: key === undefined ? base : `${base}/${encodeKeyPath(key)}` };
    }
    return { host: `${bucket}.${this.#endpoint.host}`, path: `/${encodeKeyPath(key ?? '')}` };
  }

  async #exchange(method: string, key: string | undefined, opts: RequestOptions): Promise<Exchange> {
    const { host, path } = this.#target(key);
    const query = opts.query ?? [];
    const body = opts.body ?? EMPTY_BODY;
    const signed = signRequest(
      { method, host, path, query, headers: opts.headers, payloadHash: sha256Hex(body) },
      this.#config,
      this.#now(),
    );
    const qs = canonicalQuery(query);
    const url = `${this.#endpoint.protocol}//${host}${path}${qs ? `?${qs}` : ''}`;
    const target = `${method} ${key ?? this.#config.bucket}`;
    const signal = AbortSignal.timeout(opts.timeoutMs ?? this.#timeoutMs);
    const send = () =>
      this.#fetch(url, {
        method,
        headers: signed.headers,
        body: method === 'PUT' ? body : undefined,
        redirect: 'error',
        signal,
      });
    // The first attempt may have reached the storage: a repeated conditional PUT would then find its own object.
    const repeatable = method !== 'PUT' || opts.headers?.['if-none-match'] === undefined;
    try {
      const res = await send().catch((err: unknown) => {
        // A storage may close an idle connection at the moment fetch reuses it.
        if (repeatable && isDroppedConnection(err)) return send();
        throw err;
      });
      const success = (res.status >= 200 && res.status < 300) || res.status === 304;
      const maxBytes = success ? (opts.maxBytes ?? DEFAULT_SMALL_MAX_BYTES) : DEFAULT_SMALL_MAX_BYTES;
      return { status: res.status, headers: res.headers, body: await readBounded(res, maxBytes, target, signal) };
    } catch (cause) {
      if (cause instanceof S3Error) throw cause;
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new S3Error(0, 'NetworkError', `S3 ${target} failed: ${reason}`, { cause });
    }
  }

  #error(ex: Exchange, op: string, target: string): S3Error {
    const text = new TextDecoder().decode(ex.body);
    const code = capText(xmlText(text, 'Code'));
    const message = capText(xmlText(text, 'Message'));
    if (code === 'RequestTimeTooSkewed') return new ClockSkewError(ex.status);
    if (code === undefined && ex.status === 403) {
      const serverTime = Date.parse(ex.headers.get('date') ?? '');
      if (Math.abs(serverTime - this.#now().getTime()) > MAX_CLOCK_SKEW_MS) return new ClockSkewError(ex.status);
    }
    const resolved = code ?? `Http${ex.status}`;
    return new S3Error(
      ex.status,
      resolved,
      `S3 ${op} ${target} failed: ${ex.status} ${resolved}${message ? `: ${message}` : ''}`,
    );
  }
}

function capText(text: string | undefined): string | undefined {
  return text !== undefined && text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text;
}

function isDroppedConnection(err: unknown): boolean {
  // fetch puts the code on the cause, caFetch on the error itself.
  return [err, (err as Error | undefined)?.cause].some(
    (e) => e instanceof Error && 'code' in e && DROPPED_CONNECTION_CODES.has(String(e.code)),
  );
}

function ok(ex: Exchange): boolean {
  return ex.status >= 200 && ex.status < 300;
}

async function readBounded(
  res: Response,
  maxBytes: number,
  target: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!res.body) return EMPTY_BODY;
  const tooLarge = () =>
    new S3Error(res.status, 'ResponseTooLarge', `S3 ${target}: response body exceeds ${maxBytes} bytes`);
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    await res.body.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  // With `redirect: 'error'`, fetch in Node 22 and early 24 can lose its signal to garbage collection
  // once the headers are in, and a stalled body would then never end.
  const onAbort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
    // A cancelled read ends like a complete one.
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks);
}
