import { hostname } from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectMeta, SessionDetailResponse, SessionMeta, SettingsResponse } from '@claudescope/shared';
import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import { AGENT_FIXTURES, sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { ACME, atlasDir, LOCAL_MACHINE, REMOTE_MACHINE } from './golden-fixtures/shared.js';
import { alias, expectGolden } from './golden.js';

sandboxUser();

const { reindex } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { registerRoutes } = await import('../src/routes/index.js');

const AGENTS = Object.keys(AGENT_FIXTURES);
const WINDOW = { from: '2026-07-01', to: '2026-07-31', timeZone: 'UTC' };

let app: FastifyInstance;
let acme: string;

type Query = Record<string, string | number>;

async function get(path: string, query: Query = {}): Promise<{ status: number; body: unknown; total?: string }> {
  const search = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const res = await app.inject({ method: 'GET', url: search ? `${path}?${search}` : path });
  const total = res.headers[SESSIONS_TOTAL_HEADER.toLowerCase()];
  return { status: res.statusCode, body: res.json(), ...(total === undefined ? {} : { total: String(total) }) };
}

/** One entry per named request, so a failing diff says which call changed. */
async function record(path: string, cases: Record<string, Query>, view: (body: unknown, query: Query) => unknown = (b) => b): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, query] of Object.entries(cases)) {
    const res = await get(path, query);
    out[name] = { request: { path, query }, ...res, body: view(res.body, query) };
  }
  return out;
}

beforeAll(async () => {
  writeWorld();
  await reindex();
  app = Fastify();
  await registerRoutes(app);
  await app.ready();
  const projects = (await get('/api/projects')).body as ProjectMeta[];
  acme = projects.find((p) => p.cwd === ACME)!.id;
  alias(projects.find((p) => p.cwd === atlasDir())!.id, '<id of ~/src/atlas>');
});
afterAll(async () => {
  await app.close();
  await closeConnection();
});

describe('projects and sessions', () => {
  it('projects', async () => {
    await expectGolden('api/projects', await record('/api/projects', { all: {} }));
  });

  it('session list', async () => {
    await expectGolden('api/sessions', await record('/api/sessions', { all: { limit: 100 } }));
  });

  it('session sorts and filters', async () => {
    const ids = (body: unknown): unknown => (body as SessionMeta[]).map((m) => m.id);
    await expectGolden('api/sessions-queries', await record('/api/sessions', {
      ...Object.fromEntries(['recent', 'oldest', 'tokens', 'cost', 'messages', 'context', 'unknown'].map((sort) => [`sort ${sort}`, { sort }])),
      page: { limit: 3, offset: 2 },
      project: { project: acme },
      'project unknown': { project: 'nope' },
      ...Object.fromEntries(AGENTS.map((agent) => [`agent ${agent}`, { agent }])),
      branch: { branch: 'feat/login' },
      surface: { surface: 'claude-desktop' },
      'machine local': { machine: LOCAL_MACHINE, sort: 'oldest' },
      'machine remote': { machine: REMOTE_MACHINE },
      'text in title': { q: 'LOGIN' },
      'text in model': { q: 'grok-4.5' },
      'text with a wildcard': { q: '%' },
      combined: { project: acme, agent: 'claude-code', sort: 'cost', limit: 2 },
    }, ids));
  });

  const DETAILS: Record<string, string> = {
    'claude-code': 'cc-main',
    codex: '019c0000-0100-7000-8000-000000000000',
    junie: 'session-260709-main',
    pi: 'pi-main',
    opencode: 'ses_main',
    copilot: 'copilot-main',
    antigravity: '11111111-0000-4000-8000-000000000000',
    grok: 'grok-main',
    freehand: '20260722-100000-main01',
  };

  it.each(AGENTS)('session detail of %s', async (agent) => {
    const id = DETAILS[agent];
    expect(id, `add a session of ${agent}`).toBeDefined();
    await expectGolden(`api/session-detail/${agent}`, await record(`/api/sessions/${id}`, { all: {} }));
  });

  it('session detail windows', async () => {
    const outline = (body: unknown): unknown => {
      const d = body as SessionDetailResponse;
      return { window: d.window, thread: d.thread, subagents: d.subagents.map((s) => s.agentId), resume: d.resume };
    };
    await expectGolden('api/session-windows', {
      ...(await record('/api/sessions/cc-main', {
        tail: { tail: 2 },
        page: { offset: 1, limit: 2 },
        around: { around: 'cc-a3', radius: 1 },
        'short tool output': { offset: 1, limit: 1, maxToolChars: 5 },
      }, outline) as object),
      remote: await record('/api/sessions/cc-remote-ruled', { all: {} }),
      missing: await record('/api/sessions/nope', { all: {} }),
    });
  });

  it('fingerprints', async () => {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const [agent, id] of Object.entries(DETAILS)) {
      const { status, body } = await get(`/api/sessions/${id}/fingerprint`);
      const { fingerprint, ...rest } = body as { fingerprint: string };
      // It hashes the temporary paths, so only its shape and uniqueness can be pinned.
      expect(fingerprint).toMatch(/^[0-9a-f]{40}$/);
      seen.add(fingerprint);
      expect((await get(`/api/sessions/${id}/fingerprint`)).body).toEqual(body);
      out[agent] = { status, body: { ...rest, fingerprint: '<sha1>' } };
    }
    expect(seen.size).toBe(Object.keys(DETAILS).length);
    out.missing = await get('/api/sessions/nope/fingerprint');
    await expectGolden('api/fingerprints', out);
  });
});

describe('search', () => {
  it('ranked', async () => {
    await expectGolden('api/search-ranked', await record('/api/search', {
      words: { q: 'login form' },
      user: { q: 'login form', type: 'user' },
      assistant: { q: 'login form', type: 'assistant' },
      'text with a digit': { q: 'habit question 3' },
      project: { q: 'laptop', project: acme },
      machine: { q: 'laptop', machine: REMOTE_MACHINE },
      plain: { q: 'magic', format: 'plain' },
      empty: { q: ' ' },
      none: { q: 'zebra' },
    }));
  });

  it('literal', async () => {
    await expectGolden('api/search-literal', await record('/api/search', {
      'error text': { q: 'command not found', literal: 'true' },
      'tool name': { q: 'mcp__team', literal: 'true' },
      'skill name': { q: 'pl:rev', literal: '1' },
      'text of one role': { q: 'midnight', literal: 'true', type: 'user' },
      project: { q: 'laptop', literal: 'true', project: acme },
      machine: { q: 'laptop', literal: 'true', machine: LOCAL_MACHINE },
    }));
  });

  it('scopes', async () => {
    await expectGolden('api/search-scopes', await record('/api/search', {
      all: { q: 'golden', scope: 'all' },
      memory: { q: 'golden path', scope: 'memory' },
      'memory of a project': { q: 'golden', scope: 'memory', project: acme },
      'memory of another machine': { q: 'golden', scope: 'memory', machine: REMOTE_MACHINE },
    }));
  });
});

describe('analytics', () => {
  const scopes = (extra: Query = {}): Record<string, Query> => ({
    window: { ...WINDOW, ...extra },
    project: { ...WINDOW, ...extra, project: acme },
    machine: { ...WINDOW, ...extra, machine: REMOTE_MACHINE },
  });

  it('totals', async () => {
    await expectGolden('api/analytics/totals', await record('/api/analytics', {
      ...Object.fromEntries(['project', 'model', 'day', 'agent'].map((groupBy) => [groupBy, { ...WINDOW, groupBy }])),
      ...scopes(),
      'day in another zone': { ...WINDOW, groupBy: 'day', timeZone: 'Asia/Tokyo' },
      unbounded: { groupBy: 'agent' },
    }));
  });

  it('sessions', async () => {
    const outline = (body: unknown): unknown => {
      const b = body as { rows: { sessionId: string }[] };
      return { ...b, rows: b.rows.map((r) => r.sessionId) };
    };
    await expectGolden('api/analytics/sessions', {
      ...(await record('/api/analytics/sessions', scopes()) as object),
      ...(await record('/api/analytics/sessions', {
        'by context, ascending': { ...WINDOW, sort: 'contextTokens', dir: 'asc', limit: 4 },
        'by title, with more responses': { ...WINDOW, sort: 'title', dir: 'asc', minResponses: 3 },
      }, outline) as object),
    });
  });

  it('agents', async () => {
    await expectGolden('api/analytics/agents', await record('/api/analytics/agents', scopes()));
  });

  it('activity', async () => {
    const today = '2026-07-27';
    await expectGolden('api/analytics/activity', await record('/api/analytics/activity', {
      window: { ...WINDOW, today },
      machine: { ...WINDOW, today, machine: REMOTE_MACHINE },
      'another zone': { ...WINDOW, today, timeZone: 'America/Los_Angeles' },
      'legacy offset': { from: WINDOW.from, to: WINDOW.to, today, tzOffsetMinutes: 540 },
    }));
  });

  it('tools', async () => {
    await expectGolden('api/analytics/tools', {
      tools: await record('/api/analytics/tools', scopes()),
      skills: await record('/api/analytics/tools', scopes({ kind: 'skill' })),
    });
  });

  it('impact', async () => {
    await expectGolden('api/analytics/impact', {
      ...(await record('/api/analytics/impact', scopes()) as object),
      byDay: await record('/api/analytics/impact', { window: { ...WINDOW, groupBy: 'day' } }),
      byFile: await record('/api/analytics/impact', { window: { ...WINDOW, groupBy: 'file' } }),
    });
  });

  it('errors', async () => {
    await expectGolden('api/analytics/errors', await record('/api/analytics/errors', scopes()));
  });

  it('digest', async () => {
    await expectGolden('api/analytics/digest', await record('/api/analytics/digest', {
      window: WINDOW,
      machine: { ...WINDOW, machine: REMOTE_MACHINE },
      'one day in another zone': { from: '2026-07-15', to: '2026-07-15', timeZone: 'Asia/Tokyo' },
    }));
  });

  it.each(AGENTS)('insights of %s', async (agent) => {
    const cases = agent === 'claude-code' ? scopes({ agent }) : { window: { ...WINDOW, agent } };
    await expectGolden(`api/insights/${agent}`, await record('/api/analytics/insights', cases));
  });
});

describe('configuration', () => {
  it.each(['skills', 'subagents', 'extensions', 'memory', 'sources', 'machines'])('%s', async (name) => {
    await expectGolden(`api/${name}`, await record(`/api/${name}`, { all: {} }));
  });

  it('settings', async () => {
    const view = (body: unknown): unknown => {
      const b = body as SettingsResponse;
      const name = b.editable.find((s) => s.key === 'machineName')!;
      expect(name.defaultValue).toBe(hostname().trim());
      name.defaultValue = '<hostname>';
      return b;
    };
    await expectGolden('api/settings', await record('/api/settings', { all: {} }, view));
  });

  it('project memory', async () => {
    await expectGolden('api/project-memory', {
      found: await record(`/api/projects/${acme}/memory`, { all: {} }),
      missing: await record('/api/projects/nope/memory', { all: {} }),
    });
  });
});

describe('bad requests', () => {
  it('rejects unusable parameters', async () => {
    const cases: [string, Query][] = [
      ['/api/sessions/cc-main', { tail: 1, offset: 1 }],
      ['/api/search', { q: 'x', type: 'robot' }],
      ['/api/search', { q: 'x', scope: 'galaxy' }],
      ['/api/analytics', { groupBy: 'moon' }],
      ['/api/analytics', { from: 'yesterday' }],
      ['/api/analytics/sessions', { to: '2026-02-30' }],
      ['/api/analytics/agents', { from: 'yesterday' }],
      ['/api/analytics/activity', { timeZone: 'Mars/Base' }],
      ['/api/analytics/tools', { kind: 'moon' }],
      ['/api/analytics/impact', { timeZone: 'Mars/Base' }],
      ['/api/analytics/errors', { from: 'yesterday' }],
      ['/api/analytics/digest', { to: 'yesterday' }],
      ['/api/analytics/insights', { agent: 'nobody' }],
    ];
    const out: unknown[] = [];
    for (const [path, query] of cases) {
      const res = await get(path, query);
      expect(res.status, `${path} ${JSON.stringify(query)}`).toBe(400);
      out.push({ request: { path, query }, ...res });
    }
    await expectGolden('api/bad-requests', out);
  });
});
