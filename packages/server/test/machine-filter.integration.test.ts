/**
 * Sessions carry their machine, and `machine` narrows the sessions list and
 * every analytics route.
 *
 * The edges that matter:
 *   - the name comes from the indexer's in-memory map, so a local rename or a
 *     rewritten mirror `machine.json` shows after one idle pass, and a fresh
 *     process has names from the boot seed and from a pass that rewrites
 *     nothing;
 *   - a session id indexed on two machines lists only under the winner, and
 *     counts only there in the project's machine breakdown;
 *   - events-only analytics filter through the session id, which must still
 *     catch subagent rows (re-keyed to their root session);
 *   - a rule test: every registered `/api/analytics*` route honours the
 *     filter, and a route missing from the table below fails it;
 *   - the raw param is untrusted: an injection attempt and a repeated param
 *     match nothing and are never an error; an empty one is no filter;
 *   - search hits carry the machine too, and memory (read live from this
 *     machine) drops out when the search names any other machine.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  ActivityResponse,
  AgentComparisonResponse,
  AnalyticsResponse,
  DigestResponse,
  ErrorAnalyticsResponse,
  ImpactResponse,
  InsightsResponse,
  LiveResponse,
  MachineInfo,
  ProjectMeta,
  SearchResponse,
  SearchResult,
  SessionDetailResponse,
  SessionEfficiencyResponse,
  SessionMeta,
  ToolUsageResponse,
} from '@claudescope/shared';
import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import { jsonl } from './helpers.js';
import { mirrorRoot, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-machines-');
// The env var outranks settings.json and would shadow the rename below.
delete process.env.CLAUDESCOPE_MACHINE_NAME;

const { reindex, getDataVersion, resetKnownMachinesForTests, seedKnownMachines } = await import(
  '../src/data/index.js'
);
const { closeConnection } = await import('../src/db/duckdb.js');
const { localMachine } = await import('../src/machine.js');
const { saveSettings } = await import('../src/settings.js');

const M1 = randomUUID();
const M2 = randomUUID();
const CWD = '/tmp/machproj';
const LOCAL_SESSIONS = ['dup', 'loc-a'];
const M1_SESSIONS = ['rem-a', 'rem-b'];

interface SessionOpts {
  /** UTC day and hour of the first row. */
  day: string;
  hour: number;
  model: string;
  /** Tool calls of the first response; a `Write` call writes `writes`. */
  tools: string[];
  writes?: string;
  outputTokens: number;
  /** Adds an `Agent` call and its subagent file (on `subModel`). */
  subModel?: string;
}

/** A Claude Code session under `root`; every row is stamped within `hour`. */
function writeSession(root: string, id: string, o: SessionOpts): void {
  const dir = join(root, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const ts = (s: number): string => `${o.day}T${String(o.hour).padStart(2, '0')}:00:${String(s).padStart(2, '0')}.000Z`;
  const base = { sessionId: id, cwd: CWD, isSidechain: false };
  const calls: { type: string; id: string; name: string; input: Record<string, unknown> }[] = o.tools.map((name, i) => ({
    type: 'tool_use',
    id: `${id}-t${i}`,
    name,
    input: name === 'Write' ? { file_path: o.writes, content: 'one\ntwo\n' } : { command: 'ls', pattern: 'x' },
  }));
  if (o.subModel) {
    calls.push({
      type: 'tool_use',
      id: `${id}-agent`,
      name: 'Agent',
      input: { description: 'Explore the code', subagent_type: 'Explore', prompt: 'explore please' },
    });
  }
  const assistant = (uuid: string, parent: string, s: number, content: unknown[], out: number) => ({
    ...base,
    type: 'assistant',
    uuid: `${id}-${uuid}`,
    parentUuid: `${id}-${parent}`,
    timestamp: ts(s),
    message: { id: `msg-${id}-${uuid}`, role: 'assistant', model: o.model, content, usage: { input_tokens: 100, output_tokens: out } },
  });
  writeFileSync(
    join(dir, `${id}.jsonl`),
    jsonl([
      { type: 'ai-title', sessionId: id, aiTitle: `Title ${id}` },
      { ...base, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: ts(0), message: { role: 'user', content: `start ${id}` } },
      assistant('a1', 'u1', 1, calls, o.outputTokens),
      {
        ...base,
        type: 'user',
        uuid: `${id}-u2`,
        parentUuid: `${id}-a1`,
        timestamp: ts(9),
        message: { role: 'user', content: calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: 'ok' })) },
      },
      assistant('a2', 'u2', 10, [{ type: 'text', text: 'done' }], 5),
    ]),
  );
  if (o.subModel) {
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { sessionId: id, cwd: CWD, isSidechain: true, agentId: 'ex01' };
    writeFileSync(
      join(subDir, 'agent-ex01.jsonl'),
      jsonl([
        { ...sub, type: 'user', uuid: `${id}-s-u1`, parentUuid: null, timestamp: ts(2), message: { role: 'user', content: 'explore please' } },
        {
          ...sub,
          type: 'assistant',
          uuid: `${id}-s-a1`,
          parentUuid: `${id}-s-u1`,
          timestamp: ts(5),
          message: {
            id: `msg-${id}-s-a1`,
            role: 'assistant',
            model: o.subModel,
            content: [{ type: 'tool_use', id: `${id}-g1`, name: 'Glob', input: { pattern: '*' } }],
            usage: { input_tokens: 70, output_tokens: 30 },
          },
        },
      ]),
    );
    writeFileSync(join(subDir, 'agent-ex01.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Explore the code' }));
  }
}

const localRoot = box.localRoots['claude-code'];
const m1Root = mirrorRoot(box.mirrorDir, M1, 'claude-code');
const m2Root = mirrorRoot(box.mirrorDir, M2, 'claude-code');

let app: FastifyInstance;
/** Every GET route registered, as Fastify saw it. */
const registered: string[] = [];

beforeAll(async () => {
  saveSettings({ machineName: 'desk' });
  const local = { day: '2026-06-01', hour: 9, model: 'claude-opus-4-8' };
  writeSession(localRoot, 'loc-a', { ...local, tools: ['Bash', 'Write'], writes: `${CWD}/local.txt`, outputTokens: 400 });
  writeSession(localRoot, 'dup', { ...local, tools: ['Bash'], outputTokens: 40 });

  writeMirrorMachine(box.mirrorDir, M1, { id: M1, name: 'laptop' });
  const remote = { day: '2026-06-03', hour: 15, model: 'claude-sonnet-4-5' };
  writeSession(m1Root, 'rem-a', {
    ...remote,
    tools: ['Grep', 'Write'],
    writes: `${CWD}/remote.txt`,
    outputTokens: 20,
    subModel: 'claude-haiku-4-5',
  });
  writeSession(m1Root, 'rem-b', { ...remote, tools: [], outputTokens: 10 });
  // The mirror's copy of a session also indexed locally: the local copy wins.
  writeSession(m1Root, 'dup', { ...remote, tools: ['Read'], outputTokens: 900 });

  writeMirrorMachine(box.mirrorDir, M2, { id: M2, name: 'atlas' });
  writeSession(m2Root, 'm2-a', { day: '2026-06-05', hour: 12, model: 'claude-opus-4-8', tools: [], outputTokens: 7 });

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.includes('GET')) registered.push(route.url);
  });
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

const localId = (): string => localMachine().id;

async function get<T>(url: string): Promise<{ status: number; body: T; total: number | null }> {
  const res = await app.inject({ method: 'GET', url });
  const total = res.headers[SESSIONS_TOTAL_HEADER.toLowerCase()];
  return { status: res.statusCode, body: res.json() as T, total: total === undefined ? null : Number(total) };
}

async function listIds(query: string): Promise<{ ids: string[]; total: number | null; metas: SessionMeta[] }> {
  const res = await get<SessionMeta[]>(`/api/sessions?${query}`);
  expect(res.status).toBe(200);
  return { ids: res.body.map((s) => s.id).sort(), total: res.total, metas: res.body };
}

const machineOf = (metas: SessionMeta[], id: string): Pick<SessionMeta, 'machineId' | 'machineName'> => {
  const m = metas.find((s) => s.id === id)!;
  return { machineId: m.machineId, machineName: m.machineName };
};

async function liveMeta(id: string): Promise<SessionMeta | undefined> {
  const live = (await get<LiveResponse>('/api/live')).body;
  return [...live.sessions, ...live.finished].map((s) => s.meta).find((m) => m.id === id);
}

describe('sessions carry their machine', () => {
  it('in the list, for both machines', async () => {
    const { metas } = await listIds('limit=500');
    expect(machineOf(metas, 'loc-a')).toEqual({ machineId: localId(), machineName: 'desk' });
    expect(machineOf(metas, 'rem-a')).toEqual({ machineId: M1, machineName: 'laptop' });
    expect(machineOf(metas, 'm2-a')).toEqual({ machineId: M2, machineName: 'atlas' });
  });

  it('in the detail route, with the subagent run of a mirrored session', async () => {
    const detail = (await get<SessionDetailResponse>('/api/sessions/rem-a')).body;
    expect(detail.meta).toMatchObject({ machineId: M1, machineName: 'laptop' });
    expect(detail.subagents).toHaveLength(1);
  });

  it('in Live, from the snapshot', async () => {
    expect(await liveMeta('loc-a')).toMatchObject({ machineId: localId(), machineName: 'desk' });
  });
});

describe('the project machine breakdown', () => {
  it('counts each machine once per session, local first, named from the map', async () => {
    const projects = (await get<ProjectMeta[]>('/api/projects')).body;
    const project = projects.find((p) => p.cwd === CWD)!;
    expect(project.machines).toEqual([
      { machineId: localId(), machineName: 'desk', sessionCount: LOCAL_SESSIONS.length },
      { machineId: M2, machineName: 'atlas', sessionCount: 1 },
      { machineId: M1, machineName: 'laptop', sessionCount: M1_SESSIONS.length },
    ]);
    expect(project.machines.reduce((n, m) => n + m.sessionCount, 0)).toBe(project.sessionCount);
  });
});

describe('the machine filter on /api/sessions', () => {
  it('narrows the page and the total', async () => {
    const all = await listIds('limit=500');
    expect(all.total).toBe(5);
    const m1 = await listIds(`machine=${M1}`);
    expect(m1).toMatchObject({ ids: M1_SESSIONS, total: 2 });
    expect(m1.metas.every((s) => s.machineId === M1)).toBe(true);
    expect(await listIds(`machine=${localId()}`)).toMatchObject({ ids: LOCAL_SESSIONS, total: 2 });
  });

  it('lists a session found on two machines only under the winner', async () => {
    const all = await listIds('limit=500');
    expect(all.ids.filter((id) => id === 'dup')).toHaveLength(1);
    expect(machineOf(all.metas, 'dup').machineId).toBe(localId());
    const m1 = await listIds(`machine=${M1}`);
    expect(m1.ids).not.toContain('dup');
    expect(m1.total).toBe(2);
  });

  it.each([
    ['an unknown id', `machine=${randomUUID()}`],
    ['an injection attempt', `machine=${encodeURIComponent("' OR 1=1 --")}`],
    ['a repeated param', `machine=${M1}&machine=${M1}`],
  ])('matches nothing for %s, without an error', async (_label, query) => {
    expect(await listIds(query)).toMatchObject({ ids: [], total: 0 });
    expect((await listIds('limit=500')).total).toBe(5);
  });

  it('applies no filter for an empty param', async () => {
    expect((await listIds('machine=&limit=500')).total).toBe(5);
  });
});

/**
 * Per analytics route: a URL and the values that identify whose data it
 * returned (models, session ids, tools, files, hours, days). Filtering on M1
 * must yield exactly `m1`; unfiltered must differ.
 */
interface RouteCase {
  url: string;
  witness: (body: unknown) => string[];
  m1: string[];
}
const routeCase = <T>(url: string, witness: (body: T) => string[], m1: string[]): RouteCase => ({
  url,
  witness: (body) => witness(body as T),
  m1,
});

const RANGE = 'from=2026-05-01&to=2026-07-01';
const ANALYTICS: Record<string, RouteCase> = {
  // The haiku rows come from the subagent file, re-keyed to rem-a.
  '/api/analytics': routeCase<AnalyticsResponse>(
    '/api/analytics?groupBy=model',
    (b) => b.rows.map((r) => r.key),
    ['claude-haiku-4-5', 'claude-sonnet-4-5'],
  ),
  '/api/analytics/sessions': routeCase<SessionEfficiencyResponse>(
    '/api/analytics/sessions',
    (b) => b.rows.map((r) => r.sessionId),
    M1_SESSIONS,
  ),
  '/api/analytics/agents': routeCase<AgentComparisonResponse>(
    '/api/analytics/agents',
    (b) => b.rows.map((r) => `${r.connectorId} sessions=${r.sessions} subagents=${r.subagentSessions}`),
    ['claude-code sessions=2 subagents=1'],
  ),
  // 2026-06-03 is a Wednesday; the streak follows the machine too.
  '/api/analytics/activity': routeCase<ActivityResponse>(
    '/api/analytics/activity',
    (b) => [
      ...b.heatmap.map((c) => `dow=${c.dow} hour=${c.hour}`),
      ...(b.streak.lastActiveDay ? [`last=${b.streak.lastActiveDay}`] : []),
    ],
    ['dow=3 hour=15', 'last=2026-06-03'],
  ),
  '/api/analytics/tools': routeCase<ToolUsageResponse>(
    '/api/analytics/tools',
    (b) => b.rows.map((r) => r.tool),
    ['Agent', 'Glob', 'Grep', 'Write'],
  ),
  '/api/analytics/impact': routeCase<ImpactResponse>(
    '/api/analytics/impact?groupBy=file',
    (b) => b.rows.map((r) => r.key),
    [`${CWD}/remote.txt`],
  ),
  // rem-a: Grep, Write, Agent, and the subagent's Glob.
  '/api/analytics/errors': routeCase<ErrorAnalyticsResponse>(
    '/api/analytics/errors',
    (b) => b.rows.map((r) => `${r.connectorId} sessions=${r.sessions} calls=${r.toolCalls}`),
    ['claude-code sessions=2 calls=4'],
  ),
  '/api/analytics/insights': routeCase<InsightsResponse>(
    `/api/analytics/insights?agent=claude-code&${RANGE}`,
    (b) => [`sessions=${b.sessions}`],
    ['sessions=2'],
  ),
  '/api/analytics/digest': routeCase<DigestResponse>(
    `/api/analytics/digest?${RANGE}`,
    (b) => [
      ...b.models.map((r) => `model=${r.key}`),
      ...b.impact.topFiles.map((f) => `file=${f.path}`),
      ...(b.biggestSession ? [`biggest=${b.biggestSession.id}`] : []),
      ...(b.streak.lastActiveDay ? [`last=${b.streak.lastActiveDay}`] : []),
      `sessions=${b.totals.sessions}`,
    ],
    [
      'biggest=rem-a',
      `file=${CWD}/remote.txt`,
      'last=2026-06-03',
      'model=claude-haiku-4-5',
      'model=claude-sonnet-4-5',
      'sessions=2',
    ],
  ),
};

const withMachine = (url: string, query: string): string => `${url}${url.includes('?') ? '&' : '?'}${query}`;

async function witness(route: string, query?: string): Promise<string[]> {
  const { url, witness: of } = ANALYTICS[route]!;
  const res = await get<unknown>(query ? withMachine(url, query) : url);
  expect(res.status, route).toBe(200);
  return [...new Set(of(res.body))].sort();
}

describe('every analytics route honours the machine filter', () => {
  const analyticsRoutes = (): string[] => [...new Set(registered.filter((u) => u.startsWith('/api/analytics')))].sort();

  it('has a table entry for every registered /api/analytics* route', () => {
    expect(analyticsRoutes().length).toBeGreaterThanOrEqual(8);
    expect(analyticsRoutes()).toEqual(Object.keys(ANALYTICS).sort());
  });

  it.each(Object.keys(ANALYTICS))('%s returns only the mirror machine data', async (route) => {
    const filtered = await witness(route, `machine=${M1}`);
    expect(filtered).toEqual(ANALYTICS[route]!.m1);
    expect(await witness(route)).not.toEqual(filtered);
  });

  it.each(Object.keys(ANALYTICS))('%s returns nothing for an unusable machine param', async (route) => {
    const unfiltered = await witness(route);
    for (const query of [
      `machine=${randomUUID()}`,
      `machine=${encodeURIComponent("' OR 1=1 --")}`,
      `machine=${M1}&machine=${M1}`,
    ]) {
      const values = (await witness(route, query)).filter((v) => !v.startsWith('sessions='));
      expect(values, query).toEqual([]);
    }
    expect(await witness(route)).toEqual(unfiltered);
  });
});

describe('search hits carry their machine and honour the filter', () => {
  const MEMORY_TITLE = 'search-machine-fact';

  beforeAll(() => {
    const memDir = join(localRoot, CWD.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'fact.md'), `---\nname: ${MEMORY_TITLE}\n---\n\nstart here\n`);
  });

  async function search(query: string): Promise<SearchResponse> {
    const res = await get<SearchResponse>(`/api/search?q=start&${query}`);
    expect(res.status, query).toBe(200);
    return res.body;
  }
  const sessionIds = (hits: SearchResult[]): string[] => [...new Set(hits.map((h) => h.sessionId))].sort();
  const hasFact = (body: SearchResponse): boolean => body.memory.some((m) => m.title === MEMORY_TITLE);

  const MODES = [
    ['ranked', ''],
    ['literal', 'literal=true'],
  ];

  it.each(MODES)('names each hit by its session machine (%s)', async (_label, mode) => {
    const { sessions } = await search(mode);
    expect(sessionIds(sessions)).toEqual(['dup', 'loc-a', 'm2-a', 'rem-a', 'rem-b']);
    const { metas } = await listIds('limit=500');
    for (const hit of sessions) {
      expect({ machineId: hit.machineId, machineName: hit.machineName }, hit.sessionId).toEqual(machineOf(metas, hit.sessionId));
    }
    expect(sessions.find((h) => h.sessionId === 'rem-a')?.machineId).toBe(M1);
  });

  it('names a hit from a mirrored subagent row by its root session machine', async () => {
    const hits = (await get<SearchResponse>('/api/search?q=explore%20please&literal=true')).body.sessions;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.sessionId === 'rem-a' && h.machineId === M1)).toBe(true);
    expect((await get<SearchResponse>(`/api/search?q=explore%20please&literal=true&machine=${localId()}`)).body.sessions).toEqual([]);
  });

  it.each(MODES)('narrows to one machine (%s)', async (_label, mode) => {
    expect(sessionIds((await search(`${mode}&machine=${M1}`)).sessions)).toEqual(M1_SESSIONS);
    expect(sessionIds((await search(`${mode}&machine=${localId()}`)).sessions)).toEqual(LOCAL_SESSIONS);
  });

  it.each([
    ['an unknown id', `machine=${randomUUID()}`],
    ['an injection attempt', `machine=${encodeURIComponent("' OR 1=1 --")}`],
    ['a repeated param', `machine=${M1}&machine=${M1}`],
  ])('finds no session hits for %s, without an error', async (_label, query) => {
    expect((await search(query)).sessions).toEqual([]);
    expect((await search(`literal=true&${query}`)).sessions).toEqual([]);
  });

  it('applies no filter for an empty param', async () => {
    expect(sessionIds((await search('machine=')).sessions)).toEqual(sessionIds((await search('')).sessions));
  });

  it('keeps memory hits for this machine only', async () => {
    expect(hasFact(await search('scope=all'))).toBe(true);
    expect(hasFact(await search(`scope=all&machine=${localId()}`))).toBe(true);
    expect(hasFact(await search(`scope=memory&machine=${localId()}`))).toBe(true);
    for (const query of [`machine=${M1}`, `machine=${randomUUID()}`, `machine=${localId()}&machine=${localId()}`]) {
      expect((await search(`scope=all&${query}`)).memory, query).toEqual([]);
      expect((await search(`scope=memory&${query}`)).memory, query).toEqual([]);
    }
  });
});

describe('/api/machines', () => {
  it('lists every machine, the local one first, then by name', async () => {
    const { body } = await get<MachineInfo[]>('/api/machines');
    expect(body).toEqual([
      { id: localId(), name: 'desk', isLocal: true },
      { id: M2, name: 'atlas', isLocal: false },
      { id: M1, name: 'laptop', isLocal: false },
    ]);
  });
});

describe('names follow renames within one idle pass', () => {
  it('shows a local rename and a rewritten mirror machine.json without reloading a file', async () => {
    saveSettings({ machineName: 'desk-2' });
    writeMirrorMachine(box.mirrorDir, M1, { id: M1, name: 'laptop-2' });
    expect((await reindex()).reindexed).toBe(0);

    const { metas } = await listIds('limit=500');
    expect(machineOf(metas, 'loc-a')).toEqual({ machineId: localId(), machineName: 'desk-2' });
    expect(machineOf(metas, 'rem-a')).toEqual({ machineId: M1, machineName: 'laptop-2' });
    expect((await get<SessionDetailResponse>('/api/sessions/rem-a')).body.meta.machineName).toBe('laptop-2');
    expect((await liveMeta('loc-a'))?.machineName).toBe('desk-2');
    const machines = (await get<MachineInfo[]>('/api/machines')).body.map((m) => m.name);
    expect(machines).toEqual(['desk-2', 'atlas', 'laptop-2']);
  });

  it('fills the names in a fresh process from a pass that rewrites nothing', async () => {
    await closeConnection();
    resetKnownMachinesForTests();
    const version = getDataVersion();
    expect((await reindex()).reindexed).toBe(0);
    // No machines write and no derived change: the names came from the read.
    expect(getDataVersion()).toBe(version);
    const { metas } = await listIds('limit=500');
    expect(machineOf(metas, 'loc-a').machineName).toBe('desk-2');
    expect(machineOf(metas, 'rem-a').machineName).toBe('laptop-2');
  });

  it('has names in a fresh process from the boot seed, before any pass', async () => {
    await closeConnection();
    resetKnownMachinesForTests();
    await seedKnownMachines();
    const { metas } = await listIds('limit=500');
    expect(machineOf(metas, 'loc-a').machineName).toBe('desk-2');
    expect(machineOf(metas, 'rem-a').machineName).toBe('laptop-2');
    expect((await get<MachineInfo[]>('/api/machines')).body.map((m) => m.name)).toEqual(['desk-2', 'atlas', 'laptop-2']);
  });
});

describe('a mirror machine without a usable machine.json', () => {
  it('keeps its last name and its sessions while machine.json is torn', async () => {
    writeMirrorMachine(box.mirrorDir, M2, '{"id": "');
    await reindex();
    const m2 = await listIds(`machine=${M2}`);
    expect(m2).toMatchObject({ ids: ['m2-a'], total: 1 });
    expect(machineOf(m2.metas, 'm2-a')).toEqual({ machineId: M2, machineName: 'atlas' });
    expect((await get<MachineInfo[]>('/api/machines')).body).toContainEqual({ id: M2, name: 'atlas', isLocal: false });
  });
});
