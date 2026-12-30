import { Agent, request } from 'node:https';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';

const BODYLESS = new Set([204, 205, 304]);

/** fetch for a server whose certificate comes from a private authority, which fetch itself has no option for. */
export function caFetch(certificates: readonly string[]): typeof fetch {
  const agent = new Agent({ ca: [...rootCertificates, ...certificates], keepAlive: true, timeout: 30_000 });
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const req = request(
        String(input),
        {
          agent,
          method: init.method ?? 'GET',
          headers: init.headers as Record<string, string>,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && status !== 304) {
            res.destroy();
            reject(new TypeError('unexpected redirect'));
            return;
          }
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            for (const v of Array.isArray(value) ? value : [value ?? '']) headers.append(name, v);
          }
          const empty = BODYLESS.has(status) || init.method === 'HEAD';
          if (empty) res.resume();
          resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, headers }));
        },
      );
      req.on('error', reject);
      req.end(init.body as Uint8Array | undefined);
    });
}
