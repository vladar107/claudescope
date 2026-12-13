import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import {
  CONTENT_SECURITY_POLICY,
  THEME_BOOTSTRAP_SCRIPT_HASH,
  hostnameFromHeader,
  isAllowedHost,
  registerHostGuard,
  registerMutationGuard,
  registerSecurityHeaders,
} from '../src/security.js';

describe('security headers', () => {
  it('sets a CSP that confines images and connections to self/data:', async () => {
    const app = Fastify();
    registerSecurityHeaders(app);
    app.get('/anything', async () => ({ ok: true }));

    const res = await app.inject({ method: 'GET', url: '/anything' });
    const csp = res.headers['content-security-policy'];

    expect(csp).toBe(CONTENT_SECURITY_POLICY);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain('http://');
    expect(csp).not.toContain('https://');
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toContain("'unsafe-eval'");

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');

    await app.close();
  });

  it('allowlists exactly the inline theme-bootstrap script in web/index.html', () => {
    const htmlPath = fileURLToPath(new URL('../../web/index.html', import.meta.url));
    const html = readFileSync(htmlPath, 'utf8');
    const OPEN = '<script>';
    const start = html.indexOf(OPEN);
    const end = html.indexOf('</script>', start);
    expect(start, 'expected an inline <script> in web/index.html').toBeGreaterThanOrEqual(0);
    const inline = html.slice(start + OPEN.length, end);
    const hash = 'sha256-' + createHash('sha256').update(inline, 'utf8').digest('base64');
    expect(hash).toBe(THEME_BOOTSTRAP_SCRIPT_HASH);
    expect(CONTENT_SECURITY_POLICY).toContain(`'${THEME_BOOTSTRAP_SCRIPT_HASH}'`);
  });
});

describe('host guard (anti DNS-rebinding)', () => {
  function appWithGuard() {
    const app = Fastify();
    registerHostGuard(app);
    app.get('/api/health', async () => ({ ok: true }));
    return app;
  }

  it.each(['localhost', 'localhost:4317', '127.0.0.1:4317', '[::1]:4317', 'localhost:5317'])(
    'allows loopback host %s',
    async (host) => {
      const app = appWithGuard();
      const res = await app.inject({ method: 'GET', url: '/api/health', headers: { host } });
      expect(res.statusCode).toBe(200);
      await app.close();
    },
  );

  it.each(['evil.com', 'evil.com:4317', 'attacker.example:4317', 'localhost.evil.com'])(
    'rejects non-loopback host %s with 403',
    async (host) => {
      const app = appWithGuard();
      const res = await app.inject({ method: 'GET', url: '/api/health', headers: { host } });
      expect(res.statusCode).toBe(403);
      await app.close();
    },
  );

  it('isAllowedHost/hostnameFromHeader handle missing values, ports, brackets, and casing', () => {
    expect(isAllowedHost(undefined)).toBe(false);
    expect(isAllowedHost('')).toBe(false);
    expect(isAllowedHost('localhost:4317')).toBe(true);
    expect(isAllowedHost('127.0.0.1')).toBe(true);
    expect(isAllowedHost('[::1]:4317')).toBe(true);
    expect(isAllowedHost('evil.com:4317')).toBe(false);
    expect(isAllowedHost('localhost.evil.com')).toBe(false);
    expect(hostnameFromHeader('[::1]:4317')).toBe('::1');
    expect(hostnameFromHeader('LocalHost:5317')).toBe('localhost');
  });
});

describe('mutation guard (anti-CSRF on mutating routes)', () => {
  function appWithGuard() {
    const app = Fastify();
    registerMutationGuard(app);
    app.post('/api/mutate', async () => ({ ok: true }));
    app.get('/api/read', async () => ({ ok: true }));
    return app;
  }

  it.each(['cross-site', 'same-site'])(
    'rejects a POST with Sec-Fetch-Site: %s (403)',
    async (site) => {
      const app = appWithGuard();
      const res = await app.inject({
        method: 'POST',
        url: '/api/mutate',
        headers: { 'sec-fetch-site': site },
        payload: { a: 1 },
      });
      expect(res.statusCode).toBe(403);
      await app.close();
    },
  );

  it.each(['same-origin', 'none'])('allows a POST with Sec-Fetch-Site: %s', async (site) => {
    const app = appWithGuard();
    const res = await app.inject({
      method: 'POST',
      url: '/api/mutate',
      headers: { 'sec-fetch-site': site },
      payload: { a: 1 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it('allows a POST with no Sec-Fetch-Site header and a JSON body (curl / CLI)', async () => {
    const app = appWithGuard();
    const res = await app.inject({ method: 'POST', url: '/api/mutate', payload: { a: 1 } });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('rejects a non-JSON content type on a mutating request (415)', async () => {
    const app = appWithGuard();
    const res = await app.inject({
      method: 'POST',
      url: '/api/mutate',
      headers: { 'content-type': 'text/plain' },
      payload: 'a=1',
    });
    expect(res.statusCode).toBe(415);
    await app.close();
  });

  it('accepts application/json with a charset parameter', async () => {
    const app = appWithGuard();
    const res = await app.inject({
      method: 'POST',
      url: '/api/mutate',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      payload: JSON.stringify({ a: 1 }),
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('skips safe methods: a GET passes even with Sec-Fetch-Site: cross-site', async () => {
    const app = appWithGuard();
    const res = await app.inject({
      method: 'GET',
      url: '/api/read',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
