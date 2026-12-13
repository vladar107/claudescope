import type { FastifyInstance } from 'fastify';

export const THEME_BOOTSTRAP_SCRIPT_HASH = 'sha256-uVROy6kj/mNKownEAGZUVCYdHA4TIZ4PGgQn1EWD74Y=';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Shiki needs WebAssembly for its regex engine.
  `script-src 'self' 'wasm-unsafe-eval' '${THEME_BOOTSTRAP_SCRIPT_HASH}'`,
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  // CSP form-action does not inherit default-src.
  "form-action 'self'",
].join('; ');

export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    return payload;
  });
}

export const ALLOWED_HOSTNAMES = new Set(
  (process.env.CLAUDESCOPE_ALLOWED_HOSTS ?? 'localhost,127.0.0.1,::1')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);

export function hostnameFromHeader(host: string): string {
  const h = host.trim();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return (end >= 0 ? h.slice(1, end) : h).toLowerCase();
  }
  const colon = h.indexOf(':');
  return (colon >= 0 ? h.slice(0, colon) : h).toLowerCase();
}

export function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  return ALLOWED_HOSTNAMES.has(hostnameFromHeader(host));
}

export function registerHostGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    if (!isAllowedHost(req.headers.host)) {
      reply.code(403).send({ error: 'Forbidden: invalid Host header' });
      return reply;
    }
  });
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// A cross-origin POST can still carry a valid loopback Host header.
export function registerMutationGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    if (SAFE_METHODS.has(req.method)) return;
    const site = req.headers['sec-fetch-site'];
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
      reply.code(403).send({ error: 'Forbidden: cross-site request' });
      return reply;
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !isAllowedOrigin(origin)) {
      reply.code(403).send({ error: 'Forbidden: cross-origin request' });
      return reply;
    }
    const contentType = req.headers['content-type'];
    if (contentType !== undefined && !contentType.toLowerCase().startsWith('application/json')) {
      reply.code(415).send({ error: 'Unsupported content type — use application/json' });
      return reply;
    }
  });
}

export function isAllowedOrigin(origin: string): boolean {
  try {
    return ALLOWED_HOSTNAMES.has(new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase());
  } catch {
    return false;
  }
}
