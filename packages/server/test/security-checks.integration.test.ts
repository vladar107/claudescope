import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ExtensionCheck, ExtensionsResponse } from '@claudescope/shared';
import { bumpMtime, sleep, until } from './helpers.js';
import { sandboxEnv, writeAgentSession } from './mirror-fixture.js';

// Lets a test decide how long each local-projects lookup takes.
const lookups = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }));
vi.mock('../src/data/projects/local.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/data/projects/local.js')>();
  return {
    ...real,
    localProjects: async () => {
      await lookups.before?.();
      return real.localProjects();
    },
  };
});

interface OsvQuery {
  package: { name: string; ecosystem: string };
  version?: string;
  page_token?: string;
}
interface OsvResult {
  vulns?: { id: string }[];
  next_page_token?: string;
}
interface Received {
  method: string;
  url: string;
  headers: string;
  body: string;
}

let received: Received[] = [];
let malware: Record<string, string[]> = {};
let summaries: Record<string, unknown> = {};
let onBatch: ((queries: OsvQuery[], res: ServerResponse) => unknown) | undefined;

// Without a version OSV answers for every release of the package.
const lookup = (q: OsvQuery): OsvResult => {
  const ids = Object.entries(malware)
    .filter(([key]) => (q.version ? key === `${q.package.name}@${q.version}` : key.startsWith(`${q.package.name}@`)))
    .flatMap(([, list]) => list);
  return ids.length > 0 ? { vulns: ids.map((id) => ({ id })) } : {};
};

async function answerOsv(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  received.push({ method: req.method!, url: req.url!, headers: JSON.stringify(req.rawHeaders), body });
  let answer: unknown;
  if (req.url === '/v1/querybatch') {
    const { queries } = JSON.parse(body) as { queries: OsvQuery[] };
    answer = onBatch ? await onBatch(queries, res) : { results: queries.map(lookup) };
  } else {
    const id = req.url!.replace('/v1/vulns/', '');
    if (id in summaries) answer = { id, summary: summaries[id] };
    else res.statusCode = 500;
  }
  if (res.destroyed) return;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(answer ?? {}));
}

const osv = createServer((req, res) => void answerOsv(req, res));
await new Promise<void>((r) => osv.listen(0, '127.0.0.1', r));
process.env.OSV_API_URL = `http://127.0.0.1:${(osv.address() as AddressInfo).port}`;

const box = sandboxEnv('claudescope-security-');
const work = realpathSync(box.work);
const HOME_ENV = ['HOME', 'USERPROFILE'];
const savedHome = HOME_ENV.map((k) => [k, process.env[k]] as const);
for (const k of HOME_ENV) process.env[k] = work;
const PROJECT = join(work, 'src', 'planted-project-name');
const claudeHome = dirname(box.localRoots['claude-code']);
const storePath = join(box.home, 'security-checks.json');
const settingsPath = join(box.home, 'settings.json');
delete process.env.SECURITY_CHECKS_PATH;

const { refreshSecurityChecks } = await import('../src/data/extensions/security/checks.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const SRV = { command: 'npx', args: ['-y', 'srv@1.2.3'] };

let app: FastifyInstance;
let logs = '';

function writeJson(path: string, content: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(content));
  bumpMtime(path);
}

const configure = (mcpServers: Record<string, unknown>): void =>
  writeJson(join(claudeHome, '.claude.json'), { mcpServers });
const turn = (on: boolean): void => {
  process.env.CLAUDESCOPE_SECURITY_CHECKS = on ? '1' : '0';
};

async function extensions(): Promise<ExtensionsResponse> {
  const res = await app.inject({ method: 'GET', url: '/api/extensions' });
  expect(res.statusCode).toBe(200);
  return res.json() as ExtensionsResponse;
}

const allServers = (res: ExtensionsResponse) => res.agents.flatMap((a) => a.mcpServers ?? []);

async function checkOf(name: string): Promise<ExtensionCheck> {
  const server = allServers(await extensions()).find((s) => s.name === name);
  if (!server?.check) throw new Error(`${name} has no check`);
  return server.check;
}

const batches = (): { queries: OsvQuery[] }[] =>
  received.filter((r) => r.url === '/v1/querybatch').map((r) => JSON.parse(r.body) as { queries: OsvQuery[] });
const asked = (): string[] =>
  batches()
    .flatMap((b) => b.queries.map((q) => `${q.package.ecosystem}:${q.package.name}@${q.version ?? ''}`))
    .sort();

beforeAll(async () => {
  for (const root of Object.values(box.localRoots)) mkdirSync(root, { recursive: true });
  mkdirSync(PROJECT, { recursive: true });
  writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId: 's1', cwd: PROJECT });
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  app = Fastify({ logger: { stream: { write: (line: string) => void (logs += line) } } });
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

// The route starts at most one refresh a minute. Spending that slot on a frozen clock keeps
// pending rows from refreshing behind a test that drives the refresh itself.
async function spendRouteRefresh(): Promise<void> {
  vi.setSystemTime(Date.now() + HOUR);
  onBatch = undefined;
  rmSync(storePath, { force: true });
  configure({ s: SRV });
  await extensions();
  await until(() => existsSync(storePath));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  turn(true);
  await spendRouteRefresh();
  received = [];
  malware = {};
  summaries = {};
  onBatch = undefined;
  logs = '';
  for (const path of [storePath, settingsPath, join(PROJECT, '.mcp.json'), join(claudeHome, 'plugins')]) {
    rmSync(path, { recursive: true, force: true });
  }
  configure({ s: SRV });
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  vi.useRealTimers();
  delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
  osv.closeAllConnections();
  osv.close();
  for (const [k, v] of savedHome) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(box.work, { recursive: true, force: true });
});

describe('opt-in', () => {
  it('asks nothing and shows nothing by default', async () => {
    delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
    expect(await refreshSecurityChecks(T0)).toBeNull();
    const res = await extensions();
    expect(res.securityChecks).toBe(false);
    expect(allServers(res).map((s) => s.name)).toContain('s');
    expect(allServers(res).filter((s) => 'check' in s)).toEqual([]);
    expect(received).toEqual([]);
    expect(existsSync(storePath)).toBe(false);
  });

  it('hides stored answers again once turned off, even against a saved "on"', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0);
    expect((await checkOf('s')).state).toBe('flagged');
    writeJson(settingsPath, { schemaVersion: 1, securityChecks: true });
    turn(false);
    received = [];
    expect(await refreshSecurityChecks(T0 + 48 * HOUR)).toBeNull();
    const res = await extensions();
    expect(res.securityChecks).toBe(false);
    expect(JSON.stringify(res)).not.toContain('MAL-2026-1');
    expect(allServers(res).filter((s) => 'check' in s)).toEqual([]);
    expect(received).toEqual([]);
  });
});

describe('what is sent', () => {
  it('is the name, ecosystem and exact version of registry packages, nothing else', async () => {
    const plant = 'PLANTED';
    configure({
      [`${plant}-server`]: {
        command: `/opt/${plant}/bin/npx`,
        args: ['-y', '@acme/internal@1.2.3', '--token', `${plant}-tok`, `/Users/${plant}/data`, `https://u:${plant}@h.test/x`],
        env: { [`${plant}_ENV_KEY`]: `${plant}-env` },
      },
      py: { command: 'uvx', args: ['Some_Tool@2.0', '--db', `postgres://u:${plant}@h.test/db`] },
      unknownFlag: { command: 'npx', args: ['--mystery', `${plant.toLowerCase()}@1.0.0`, 'other@1.0.0'] },
      registry: { command: 'npx', args: ['--registry', `https://${plant}.test`, 'private-a@1.0.0'] },
      registryEnv: { command: 'npx', args: ['private-b@1.0.0'], env: { npm_config_registry: `https://${plant}.test` } },
      bunRegistry: { command: 'bunx', args: ['private-c@1.0.0'], env: { BUN_CONFIG_REGISTRY: `https://${plant}.test` } },
      yarnRegistry: { command: 'uvx', args: ['private-d==1.0.0'], env: { YARN_NPM_REGISTRY_SERVER: `https://${plant}.test` } },
      lateRegistry: { command: 'npm', args: ['exec', '@acme/private-e@1.2.3', `--registry=https://${plant}.test`] },
      userConfig: { command: 'npx', args: ['private-f@1.0.0'], env: { NPM_CONFIG_USERCONFIG: `/Users/${plant}/.npmrc` } },
      extra: { command: 'uvx', args: ['--with', 'private-g==1.0.0', 'visible==1.0.0'] },
      shortFlag: { command: 'npx', args: ['-p', 'private-h@1.0.0', 'bin@1.0.0'] },
      pinned: { command: 'uvx', args: ['mcp-server-git==1.2.3', '--repo', `/Users/${plant}`] },
      remote: { type: 'http', url: `https://${plant}.test/mcp`, headers: { Authorization: `Bearer ${plant}` } },
      docker: { command: 'docker', args: ['run', `${plant}/image@1.0.0`] },
      unpinned: { command: 'npx', args: ['floating@latest'] },
      range: { command: 'npx', args: ['ranged@^1.0.0'] },
      bridge: { command: 'npx', args: ['-y', '--registry=https://registry.npmjs.org', 'mcp-remote', `https://${plant}.test/sse`] },
    });
    writeJson(join(PROJECT, '.mcp.json'), { mcpServers: { inRepo: { command: 'npx', args: ['repo-pkg@3.0.0', `./${plant}`] } } });

    await refreshSecurityChecks(T0);

    expect(received.map((r) => [r.method, r.url])).toEqual([['POST', '/v1/querybatch']]);
    const body = JSON.parse(received[0]!.body) as { queries: OsvQuery[] };
    expect(Object.keys(body)).toEqual(['queries']);
    const sortKey = (q: OsvQuery) => `${q.package.name}@${q.version ?? ''}`;
    const byName = [...body.queries].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
    expect(byName).toEqual([
      { package: { name: '@acme/internal', ecosystem: 'npm' } },
      { package: { name: '@acme/internal', ecosystem: 'npm' }, version: '1.2.3' },
      { package: { name: 'floating', ecosystem: 'npm' } },
      { package: { name: 'mcp-remote', ecosystem: 'npm' } },
      { package: { name: 'mcp-server-git', ecosystem: 'PyPI' } },
      { package: { name: 'mcp-server-git', ecosystem: 'PyPI' }, version: '1.2.3' },
      { package: { name: 'ranged', ecosystem: 'npm' } },
      { package: { name: 'repo-pkg', ecosystem: 'npm' } },
      { package: { name: 'repo-pkg', ecosystem: 'npm' }, version: '3.0.0' },
      { package: { name: 'some-tool', ecosystem: 'PyPI' } },
      { package: { name: 'some-tool', ecosystem: 'PyPI' }, version: '2.0' },
    ]);
    expect(JSON.stringify(received).toLowerCase()).not.toContain('planted');

    const states = Object.fromEntries(allServers(await extensions()).map((s) => [s.name, s.check?.reason ?? s.check?.state]));
    expect(states).toMatchObject({
      [`${plant}-server`]: 'clear',
      unknownFlag: 'unrecognized',
      registry: 'custom-registry',
      registryEnv: 'custom-registry',
      bunRegistry: 'custom-registry',
      yarnRegistry: 'custom-registry',
      lateRegistry: 'custom-registry',
      userConfig: 'custom-registry',
      extra: 'unrecognized',
      shortFlag: 'unrecognized',
      pinned: 'clear',
      remote: 'remote',
      docker: 'no-registry',
      unpinned: 'clear',
      range: 'clear',
      bridge: 'clear',
    });
  });

  it('is nothing when no server runs a registry package', async () => {
    configure({ s: { command: 'npx', args: ['--mystery', 'srv@1.0.0'] }, d: { command: 'docker', args: ['run', 'srv'] } });
    await refreshSecurityChecks(T0);
    expect(received).toEqual([]);
  });

  it('names a package once when servers run different versions of it', async () => {
    configure({ a: SRV, b: { command: 'npx', args: ['srv@2.0.0'] }, c: { command: 'npx', args: ['srv@latest'] } });
    await refreshSecurityChecks(T0);
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3', 'npm:srv@2.0.0']);
  });

  it('checks plugin and in-repo servers, asking once for a package they share', async () => {
    const installPath = join(claudeHome, 'plugins', 'cache', 'mk', 'pl', '1.0');
    writeJson(join(claudeHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'pl@mk': [{ scope: 'user', installPath, version: '1.0' }] },
    });
    writeJson(join(installPath, '.mcp.json'), { mcpServers: { bundled: SRV } });
    writeJson(join(PROJECT, '.mcp.json'), { mcpServers: { inRepo: SRV } });
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };

    await refreshSecurityChecks(T0);

    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
    const servers = allServers(await extensions());
    expect(new Set(servers.map((s) => s.scope))).toEqual(new Set(['user', 'plugin', 'project']));
    expect(servers.filter((s) => s.check?.state !== 'flagged')).toEqual([]);
  });

  it('shares one run between concurrent refreshes', async () => {
    const [a, b] = await Promise.all([refreshSecurityChecks(T0), refreshSecurityChecks(T0), refreshSecurityChecks(T0)]);
    expect(batches()).toHaveLength(1);
    expect(b).toEqual(a);
  });

  it('shares it even when a later projects lookup outlasts the OSV answer', async () => {
    let calls = 0;
    lookups.before = async () => {
      if (++calls === 1) return;
      await until(() => existsSync(storePath));
      await sleep(50);
    };
    try {
      const results = await Promise.all([refreshSecurityChecks(T0), refreshSecurityChecks(T0), refreshSecurityChecks(T0)]);
      expect(batches()).toHaveLength(1);
      expect(results[0]).toMatchObject({ packages: 1, queried: 2 });
      expect(results).toEqual([results[0], results[0], results[0]]);
    } finally {
      lookups.before = undefined;
    }
  });
});

describe('the verdict', () => {
  it.each([{}, { vulns: [] }])('is clear for the empty answer %j', async (entry) => {
    onBatch = (queries) => ({ results: queries.map(() => entry) });
    await refreshSecurityChecks(T0);
    expect((await checkOf('s')).state).toBe('clear');
  });

  it('is clear when only ordinary advisories are known', async () => {
    malware = { 'srv@1.2.3': ['GHSA-aaaa-bbbb-cccc', 'PYSEC-2024-154', 'CVE-2024-1', 'XMAL-2024-1', 'MAL-2024-1-draft'] };
    await refreshSecurityChecks(T0);
    const check = await checkOf('s');
    expect(check).toMatchObject({ state: 'clear', source: 'osv', checkedAt: new Date(T0).toISOString() });
    expect(check.advisories).toBeUndefined();
    expect(check.match).toBeUndefined();
  });

  it('tells the pinned release being flagged from another one being flagged', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'], 'srv@6.6.6': ['MAL-2026-2'] };
    configure({
      hit: SRV,
      near: { command: 'npx', args: ['srv@2.0.0'] },
      floating: { command: 'npx', args: ['srv@latest'] },
      other: { command: 'npx', args: ['srv-other@1.2.3'] },
    });
    await refreshSecurityChecks(T0);
    const verdict = async (name: string) => {
      const { state, match, advisories } = await checkOf(name);
      return [state, match, advisories?.map((a) => a.id)];
    };
    expect(await verdict('hit')).toEqual(['flagged', 'version', ['MAL-2026-1']]);
    expect(await verdict('near')).toEqual(['flagged', 'package', ['MAL-2026-1', 'MAL-2026-2']]);
    expect(await verdict('floating')).toEqual(['flagged', 'package', ['MAL-2026-1', 'MAL-2026-2']]);
    expect(await verdict('other')).toEqual(['clear', undefined, undefined]);
  });

  it('flags an unpinned package for a MAL- id on a later page', async () => {
    configure({ s: { command: 'npx', args: ['srv'] } });
    onBatch = (queries) => ({
      results: queries.map((q) =>
        q.page_token ? { vulns: [{ id: 'MAL-2026-7' }] } : { vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }], next_page_token: 'p2' },
      ),
    });
    await refreshSecurityChecks(T0);
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', match: 'package', advisories: [{ id: 'MAL-2026-7' }] });
    expect(batches().map((b) => b.queries)).toEqual([
      [{ package: { name: 'srv', ecosystem: 'npm' } }],
      [{ package: { name: 'srv', ecosystem: 'npm' }, page_token: 'p2' }],
    ]);
  });

  it('keeps only the MAL- ids of a mixed answer, with a tidy summary when there is one', async () => {
    malware = { 'srv@1.2.3': ['GHSA-aaaa-bbbb-cccc', 'MAL-2026-1', 'MAL-2026-2', 'MAL-2026-3'] };
    summaries = { 'MAL-2026-1': '  Malicious\n\n code\tin srv ', 'MAL-2026-3': 'x'.repeat(500) };
    await refreshSecurityChecks(T0);
    const check = await checkOf('s');
    expect(check).toMatchObject({ state: 'flagged', package: { name: 'srv', version: '1.2.3' } });
    expect(check.advisories).toEqual([
      { id: 'MAL-2026-1', url: 'https://osv.dev/vulnerability/MAL-2026-1', summary: 'Malicious code in srv' },
      { id: 'MAL-2026-2', url: 'https://osv.dev/vulnerability/MAL-2026-2' },
      { id: 'MAL-2026-3', url: 'https://osv.dev/vulnerability/MAL-2026-3', summary: 'x'.repeat(200) },
    ]);
  });

  it('counts a MAL- id on a later page, for the package that page belongs to', async () => {
    configure({ clean: { command: 'npx', args: ['clean@1.0.0'] }, s: SRV });
    onBatch = (queries) => ({
      results: queries.map((q): OsvResult => {
        if (q.package.name !== 'srv') return {};
        return q.page_token === 'p2'
          ? { vulns: [{ id: 'MAL-2026-7' }] }
          : { vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }], next_page_token: 'p2' };
      }),
    });
    await refreshSecurityChecks(T0);
    expect((await checkOf('s')).advisories?.map((a) => a.id)).toEqual(['MAL-2026-7']);
    expect((await checkOf('clean')).state).toBe('clear');
  });
});

describe('an incomplete answer', () => {
  it.each<[string, NonNullable<typeof onBatch>]>([
    ['a non-2xx status', (queries, res) => ((res.statusCode = 503), { results: queries.map(() => ({})) })],
    ['too few results', (queries) => ({ results: queries.slice(1).map(() => ({})) })],
    ['too many results', (queries) => ({ results: [...queries, null].map(() => ({})) })],
    ['no results', () => ({})],
    ['paging that never ends', (queries) => ({ results: queries.map(() => ({ next_page_token: 'again' })) })],
    ['a null entry', (queries) => ({ results: queries.map(() => null) })],
    ['an entry with an error', (queries) => ({ results: queries.map(() => ({ error: 'backend' })) })],
    ['an entry with an error beside vulns', (queries) => ({ results: queries.map(() => ({ vulns: [], error: 'x' })) })],
    ['vulns that is not a list', (queries) => ({ results: queries.map(() => ({ vulns: { id: 'MAL-2026-1' } })) })],
    ['null vulns', (queries) => ({ results: queries.map(() => ({ vulns: null })) })],
    ['a vuln without an id', (queries) => ({ results: queries.map(() => ({ vulns: [{ modified: 'x' }] })) })],
    ['a vuln with a numeric id', (queries) => ({ results: queries.map(() => ({ vulns: [{ id: 7 }] })) })],
    ['a null vuln', (queries) => ({ results: queries.map(() => ({ vulns: [null] })) })],
    ['a page token that is not a string', (queries) => ({ results: queries.map(() => ({ next_page_token: 2 })) })],
    ['only the by-name entry malformed', (queries) => ({ results: queries.map((q) => (q.version ? {} : null)) })],
    ['only the by-version entry malformed', (queries) => ({ results: queries.map((q) => (q.version ? null : {})) })],
    ['a dropped connection', (_queries, res) => void res.destroy()],
  ])('(%s) rejects and leaves the stored answers alone', async (_label, broken) => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0);
    const before = readFileSync(storePath, 'utf8');

    configure({ s: SRV, added: { command: 'npx', args: ['added@1.0.0'] } });
    onBatch = broken;
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow();

    expect(readFileSync(storePath, 'utf8')).toBe(before);
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', checkedAt: new Date(T0).toISOString() });
    expect((await checkOf('added')).state).toBe('pending');
  });
});

describe('switching checks off during a refresh', () => {
  const offThen = (answer: (queries: OsvQuery[]) => unknown) => {
    onBatch = (queries) => {
      turn(false);
      return answer(queries);
    };
  };
  const many = Object.fromEntries(
    Array.from({ length: 501 }, (_, i) => [`m${i}`, { command: 'npx', args: [`many-${i}`] }]),
  );

  it.each<[string, () => void]>([
    ['later batches', () => (configure(many), offThen((queries) => ({ results: queries.map(() => ({})) })))],
    ['later pages', () => offThen((queries) => ({ results: queries.map(() => ({ next_page_token: 'p2' })) }))],
    ['summary lookups', () => offThen((queries) => ({ results: queries.map(() => ({ vulns: [{ id: 'MAL-2026-1' }] })) }))],
  ])('stops %s and stores nothing', async (_label, arrange) => {
    arrange();
    expect(await refreshSecurityChecks(T0)).toBeNull();
    expect(received).toHaveLength(1);
    expect(existsSync(storePath)).toBe(false);
  });

  it('would otherwise have asked in two batches', async () => {
    configure(many);
    await refreshSecurityChecks(T0);
    expect(batches().map((b) => b.queries.length)).toEqual([500, 1]);
  });
});

describe('stored answers', () => {
  it('are reused for a day and asked again after it', async () => {
    await refreshSecurityChecks(T0);
    configure({ s: SRV, added: { command: 'npx', args: ['added@1.0.0'] } });
    expect((await checkOf('added')).state).toBe('pending');

    received = [];
    await refreshSecurityChecks(T0 + 23 * HOUR);
    expect(asked()).toEqual(['npm:added@', 'npm:added@1.0.0']);

    received = [];
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0 + 25 * HOUR);
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
    expect((await checkOf('s')).state).toBe('flagged');
  });

  it('keep the flag of a package that is briefly not listed, without asking about it', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0);
    configure({});
    onBatch = (_queries, res) => void res.destroy();
    received = [];
    await refreshSecurityChecks(T0 + 30 * HOUR);
    expect(received).toEqual([]);
    expect(readFileSync(storePath, 'utf8')).toContain('MAL-2026-1');

    configure({ s: SRV });
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', checkedAt: new Date(T0).toISOString() });
    onBatch = undefined;
    received = [];
    await refreshSecurityChecks(T0 + 31 * HOUR);
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
  });

  it('survive another package being asked about while unlisted', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0);
    configure({ added: { command: 'npx', args: ['added@1.0.0'] } });
    received = [];
    await refreshSecurityChecks(T0 + HOUR);
    expect(asked()).toEqual(['npm:added@', 'npm:added@1.0.0']);
    configure({ s: SRV });
    expect((await checkOf('s')).state).toBe('flagged');
  });

  it('leave a pinned row pending until both its answers are there, and date it by the older', async () => {
    configure({ s: { command: 'npx', args: ['srv'] } });
    await refreshSecurityChecks(T0);
    expect((await checkOf('s')).state).toBe('clear');
    configure({ s: SRV });
    expect(await checkOf('s')).toEqual({ state: 'pending', source: 'osv', package: { ecosystem: 'npm', name: 'srv', version: '1.2.3' } });

    received = [];
    await refreshSecurityChecks(T0 + HOUR);
    expect(asked()).toEqual(['npm:srv@1.2.3']);
    expect(await checkOf('s')).toMatchObject({ state: 'clear', checkedAt: new Date(T0).toISOString() });

    received = [];
    await refreshSecurityChecks(T0 + 24 * HOUR);
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
    expect(await checkOf('s')).toMatchObject({ state: 'clear', checkedAt: new Date(T0 + 24 * HOUR).toISOString() });
  });

  it('never blame another version when the pinned one is flagged after its own answer', async () => {
    configure({ s: { command: 'npx', args: ['srv'] } });
    await refreshSecurityChecks(T0);
    configure({ s: SRV });
    await refreshSecurityChecks(T0 + 5 * HOUR);
    expect((await checkOf('s')).state).toBe('clear');

    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0 + 24 * HOUR);
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', match: 'version', advisories: [{ id: 'MAL-2026-1' }] });
  });

  it.each<[string, Record<string, string[]>, object]>([
    ['flagged itself', { 'srv@1.2.3': ['MAL-2026-1'] }, { state: 'flagged', match: 'version' }],
    ['clean beside a flagged one', { 'srv@6.6.6': ['MAL-2026-2'] }, { state: 'flagged', match: 'package' }],
    ['clean', {}, { state: 'clear' }],
  ])('leave a re-pinned release pending until it is asked about again (%s)', async (_label, now, verdict) => {
    await refreshSecurityChecks(T0);
    configure({ s: { command: 'npx', args: ['srv'] } });
    malware = now;
    received = [];
    await refreshSecurityChecks(T0 + 24 * HOUR);
    expect(asked()).toEqual(['npm:srv@']);

    configure({ s: SRV });
    expect(await checkOf('s')).toEqual({ state: 'pending', source: 'osv', package: { ecosystem: 'npm', name: 'srv', version: '1.2.3' } });
    received = [];
    await refreshSecurityChecks(T0 + 25 * HOUR);
    expect(asked()).toEqual(['npm:srv@1.2.3']);
    expect(await checkOf('s')).toMatchObject(verdict);
  });

  it('ask again within the day about a release answered before its package', async () => {
    await refreshSecurityChecks(T0);
    configure({ s: { command: 'npx', args: ['srv'] } });
    const store = JSON.parse(readFileSync(storePath, 'utf8')) as { osv: Record<string, { checkedAt: string }> };
    store.osv['npm:srv@']!.checkedAt = new Date(T0 + HOUR).toISOString();
    writeJson(storePath, store);
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    configure({ s: SRV });
    received = [];
    await refreshSecurityChecks(T0 + 2 * HOUR);
    expect(asked()).toEqual(['npm:srv@1.2.3']);
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', match: 'version' });
  });

  it('for a version no longer pinned age out on their own', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    await refreshSecurityChecks(T0);
    configure({ s: { command: 'npx', args: ['srv'] } });
    malware = {};
    await refreshSecurityChecks(T0 + 7 * 24 * HOUR);
    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { osv: object };
    expect(Object.keys(stored.osv)).toEqual(['npm:srv@']);
    expect((await checkOf('s')).state).toBe('clear');
  });

  it('are dropped once unlisted and seven days old', async () => {
    await refreshSecurityChecks(T0);
    configure({});
    await refreshSecurityChecks(T0 + 7 * 24 * HOUR - 1);
    expect(readFileSync(storePath, 'utf8')).toContain('srv');
    await refreshSecurityChecks(T0 + 7 * 24 * HOUR);
    expect(readFileSync(storePath, 'utf8')).not.toContain('srv');
  });

  it.skipIf(process.platform === 'win32')('are kept in an owner-only file', async () => {
    await refreshSecurityChecks(T0);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });

  type Entry = { checkedAt: unknown; findings: unknown };
  const edit = (fn: (entry: Entry, store: Record<string, unknown>) => void) => (raw: string): string => {
    const store = JSON.parse(raw) as Record<string, unknown> & { osv: Record<string, Entry> };
    for (const entry of Object.values(store.osv)) fn(entry, store);
    return JSON.stringify(store);
  };

  it('are read back from a file rewritten with the same content', async () => {
    await refreshSecurityChecks(T0);
    writeFileSync(storePath, edit(() => {})(readFileSync(storePath, 'utf8')));
    bumpMtime(storePath);
    expect((await checkOf('s')).state).toBe('clear');
  });

  it.each<[string, (raw: string) => string]>([
    ['truncated JSON', (raw) => raw.slice(0, -10)],
    ['JSON null', () => 'null'],
    ['another schema version', edit((_e, store) => (store.schemaVersion = 99))],
    ['an unparsable date', edit((e) => (e.checkedAt = 'yesterday-ish'))],
    ['a finding that is not a MAL- id', edit((e) => (e.findings = [{ id: 'GHSA-aaaa-bbbb-cccc' }]))],
    ['a finding without an id', edit((e) => (e.findings = [{}]))],
    ['no findings list', edit((e) => delete e.findings)],
  ])('(%s) are no answer, never a clean one', async (_label, corrupt) => {
    await refreshSecurityChecks(T0);
    writeFileSync(storePath, corrupt(readFileSync(storePath, 'utf8')));
    bumpMtime(storePath);

    const check = await checkOf('s');
    expect(check.state).toBe('pending');
    expect(check.checkedAt).toBeUndefined();

    received = [];
    await refreshSecurityChecks(T0 + HOUR);
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
    expect((await checkOf('s')).state).toBe('clear');
  });
});

describe('one unreadable answer of two', () => {
  it.each([
    ['npm:srv@', ['npm:srv@', 'npm:srv@1.2.3']],
    ['npm:srv@1.2.3', ['npm:srv@1.2.3']],
  ])('(%s) makes a pinned row pending until %j is answered', async (key, askedAgain) => {
    await refreshSecurityChecks(T0);
    const store = JSON.parse(readFileSync(storePath, 'utf8')) as { osv: Record<string, { findings: unknown }> };
    store.osv[key]!.findings = [{ id: 'GHSA-aaaa-bbbb-cccc' }];
    writeJson(storePath, store);
    expect((await checkOf('s')).state).toBe('pending');
    received = [];
    await refreshSecurityChecks(T0 + HOUR);
    expect(asked()).toEqual(askedAgain);
    expect((await checkOf('s')).state).toBe('clear');
  });
});

describe('the refresh result', () => {
  it('counts packages, however many answers each one took', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'], '@acme/tool@2.0.0': ['MAL-2026-2'] };
    expect(await refreshSecurityChecks(T0)).toEqual({ packages: 1, queried: 2, flagged: 1, skills: 0, skillsFlagged: 0 });
    configure({
      s: SRV,
      clean: { command: 'npx', args: ['clean'] },
      a: { command: 'npx', args: ['@acme/tool@2.0.0'] },
      b: { command: 'npx', args: ['@acme/tool@3.0.0'] },
    });
    expect(await refreshSecurityChecks(T0 + HOUR)).toEqual({ packages: 3, queried: 4, flagged: 2, skills: 0, skillsFlagged: 0 });
  });
});

describe('opening the extensions page', () => {
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('refreshes a pinned row whose release answer is older than its package answer', async () => {
    const start = Date.now();
    await refreshSecurityChecks(start);
    const store = JSON.parse(readFileSync(storePath, 'utf8')) as { osv: Record<string, { checkedAt: string }> };
    store.osv['npm:srv@']!.checkedAt = new Date(start + 30_000).toISOString();
    writeJson(storePath, store);
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    received = [];
    later(61_000);
    expect((await checkOf('s')).state).toBe('pending');
    await until(() => readFileSync(storePath, 'utf8').includes('MAL-2026-1'));
    expect(asked()).toEqual(['npm:srv@1.2.3']);
    expect(await checkOf('s')).toMatchObject({ state: 'flagged', match: 'version' });
  });

  it('starts a refresh for a pending server without waiting for a slow answer', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    onBatch = async (queries) => {
      await gate;
      return { results: queries.map(lookup) };
    };
    later(61_000);
    expect((await checkOf('s')).state).toBe('pending');
    await until(() => received.length > 0);
    expect((await checkOf('s')).state).toBe('pending');
    release();
    await until(() => existsSync(storePath));
    expect((await checkOf('s')).state).toBe('flagged');
    expect(asked()).toEqual(['npm:srv@', 'npm:srv@1.2.3']);
  });

  it('retries an unreachable OSV once a minute, not on every request, and logs no package', async () => {
    onBatch = (_queries, res) => void res.destroy();
    const poll = async () => {
      for (let i = 0; i < 4; i++) {
        expect((await checkOf('s')).state).toBe('pending');
        await sleep(30);
      }
    };
    later(61_000);
    await poll();
    later(58_000);
    await poll();
    expect(batches()).toHaveLength(1);
    later(3_000);
    await poll();
    expect(batches()).toHaveLength(2);
    expect(logs).not.toContain('srv');
  });

  it('still refreshes after the system clock moved backwards', async () => {
    later(-30 * 60_000);
    expect((await checkOf('s')).state).toBe('pending');
    await until(() => existsSync(storePath));
    expect((await checkOf('s')).state).toBe('clear');
    expect(batches()).toHaveLength(1);
  });

  it('sends nothing when no server is pending or checks are off', async () => {
    turn(false);
    later(61_000);
    await extensions();
    await sleep(50);
    expect(received).toEqual([]);

    turn(true);
    await refreshSecurityChecks(T0);
    configure({ s: SRV, docker: { command: 'docker', args: ['run', 'x'] }, remote: { url: 'https://api.test/mcp' } });
    received = [];
    later(61_000);
    expect((await checkOf('s')).state).toBe('clear');
    await sleep(50);
    expect(received).toEqual([]);
  });
});

describe('turning checks on in Settings', () => {
  const put = (securityChecks: boolean) =>
    app.inject({ method: 'PUT', url: '/api/settings', payload: { set: { securityChecks } } });

  beforeEach(() => {
    delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
  });

  it('starts a refresh, and turning them off does not', async () => {
    malware = { 'srv@1.2.3': ['MAL-2026-1'] };
    expect((await put(true)).statusCode).toBe(200);
    await until(() => existsSync(storePath));
    expect((await checkOf('s')).state).toBe('flagged');

    received = [];
    expect((await put(false)).statusCode).toBe(200);
    expect(await refreshSecurityChecks(T0 + 1000 * HOUR)).toBeNull();
    expect((await extensions()).securityChecks).toBe(false);
    expect(received).toEqual([]);
  });

  it('succeeds while OSV is unreachable, logging neither the packages nor the error', async () => {
    onBatch = (_queries, res) => void res.destroy();
    expect((await put(true)).statusCode).toBe(200);
    await until(() => logs.includes('security check refresh failed'));
    expect((await checkOf('s')).state).toBe('pending');
    expect(logs).not.toContain('srv');
    const line = logs.split('\n').find((l) => l.includes('security check refresh failed'))!;
    expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['hostname', 'level', 'msg', 'pid', 'time']);
  });
});
