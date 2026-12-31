import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { InsightFinding, InsightsResponse, SessionDetailResponse, SessionMeta } from '@claudescope/shared';
import { SECRET_LABELS } from '@claudescope/shared';
import { anthropicKey, FAKE_SECRETS, githubToken } from '../../shared/test/fake-secrets.js';
import { rollout } from './connector-fixtures/codex.js';
import { scanAll } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';

vi.setConfig({ hookTimeout: 120_000 });

const WINDOW = { from: '2026-01-01', to: '2026-01-31', timeZone: 'UTC' };
const RANGE = new URLSearchParams(WINDOW).toString();
const LATER = { from: '2026-08-01', to: '2026-08-31', timeZone: 'UTC' };

// Each group of sessions leaks a kind of its own, so that one finding tells what became of the group.
const [NPM] = FAKE_SECRETS['npm-token'] as [string];
const [GITLAB] = FAKE_SECRETS['gitlab-token'] as [string];
const [STRIPE] = FAKE_SECRETS['stripe-key'] as [string];
const [SENDGRID] = FAKE_SECRETS['sendgrid-key'] as [string];
const [HUGGING] = FAKE_SECRETS['huggingface-token'] as [string];
const [GOOGLE] = FAKE_SECRETS['google-key'] as [string];
const ALL = [NPM, GITLAB, STRIPE, SENDGRID, HUGGING, GOOGLE, githubToken(), anthropicKey()];

type Content = string | object[];
function write(id: string, day: number, turns: [uuid: string, role: 'user' | 'assistant', content: Content][], forkedFrom?: string): void {
  const dir = join(process.env.CLAUDE_PROJECTS_DIR!, 'enc-reports');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), jsonl(turns.map(([uuid, role, content], n) => ({
    type: role, uuid, parentUuid: turns[n - 1]?.[0] ?? null, sessionId: id, cwd: '/tmp/reports', isSidechain: false,
    timestamp: `2026-01-${String(day).padStart(2, '0')}T10:00:${String(n).padStart(2, '0')}.000Z`,
    message: { role, content, ...(role === 'assistant' ? { id: `m-${uuid}`, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 } } : {}) },
    ...(forkedFrom && !uuid.startsWith(id) ? { forkedFrom: { sessionId: forkedFrom, messageUuid: uuid } } : {}),
  }))));
}
const bash = (id: string, command: string): object => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const answer = (id: string, content: string, isError = false): object => ({ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

const v7 = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;
type Rec = { type: string; payload: Record<string, unknown> };
const meta = (id: string, extra: object = {}): Rec => ({ type: 'session_meta', payload: { id, cwd: '/tmp/reports', model_provider: 'openai', ...extra } });
const turn = (n: number, text: string): Rec[] => [
  { type: 'event_msg', payload: { type: 'task_started', turn_id: v7(n) } },
  { type: 'turn_context', payload: { turn_id: v7(n), model: 'gpt-5.4', cwd: '/tmp/reports' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
];
const thread = (n: number, records: Rec[]): Promise<unknown> =>
  rollout(v7(n), records.map((r, i) => ({ timestamp: new Date(Date.UTC(2026, 7, 1, 10, n % 60, i)).toISOString(), ...r })));

async function writeCodexForks(): Promise<void> {
  const root = [meta(v7(100)), ...turn(110, `the key is ${NPM}`)];
  const child = [meta(v7(200), { forked_from_id: v7(100) }), ...root, ...turn(210, 'go on')];
  await thread(100, root);
  await thread(200, child);
  await thread(300, [meta(v7(300), { forked_from_id: v7(200) }), ...child, ...turn(310, 'and on')]);

  // The thread that these two were forked from is gone.
  const missing = [meta(v7(500)), ...turn(510, `the key is ${GITLAB}`)];
  for (const n of [600, 620]) await thread(n, [meta(v7(n), { forked_from_id: v7(500) }), ...missing, ...turn(n + 1, 'go on')]);

  // A subagent that starts with a copy of its parent's messages is part of the parent's session.
  const spawner = [meta(v7(400)), ...turn(410, `the key is ${STRIPE}`)];
  await thread(400, spawner);
  await thread(450, [
    meta(v7(450), { forked_from_id: v7(400), thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: v7(400), depth: 1, agent_role: 'worker' } } } }),
    ...spawner, ...turn(460, 'look around'),
  ]);
}

let app: FastifyInstance;
let client: Client;
let base = '';
let logged = '';

beforeAll(async () => {
  const log = (...args: unknown[]): void => void (logged += `${args.map(String).join(' ')}\n`);
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(log);

  write('main', 6, [
    ['main-1', 'user', `my token ${githubToken()} please`],
    ['main-2', 'assistant', [{ type: 'text', text: 'ok' }, bash('t1', `curl -H ${githubToken()}`)]],
    ['main-3', 'user', [answer('t1', `answer ${githubToken()}`)]],
  ]);
  write('fork', 7, [
    ['main-1', 'user', `my token ${githubToken()} please`],
    ['main-2', 'assistant', [{ type: 'text', text: 'ok' }, bash('t1', `curl -H ${githubToken()}`)]],
    ['main-3', 'user', [answer('t1', `answer ${githubToken()}`)]],
    ['fork-1', 'user', 'another way'],
  ], 'main');
  for (const n of [1, 2]) write(`apart-${n}`, 8 + n, [[`apart-${n}-1`, 'user', `again ${SENDGRID}`]]);
  // Sessions with the habits that the other detectors report.
  for (const n of [1, 2, 3, 4]) {
    const id = `habit-${n}`;
    write(id, 12 + n, [
      [`${id}-1`, 'user', `use ${anthropicKey()}`],
      [`${id}-2`, 'assistant', [bash(`${id}-t1`, 'deploy')]],
      [`${id}-3`, 'user', [answer(`${id}-t1`, `Error: the key ${HUGGING} was rejected`, true)]],
      [`${id}-4`, 'assistant', [bash(`${id}-t2`, 'git push')]],
      [`${id}-5`, 'user', [answer(`${id}-t2`, "The user doesn't want to proceed with this tool use. The tool use was rejected.", true)]],
      [`${id}-6`, 'assistant', [bash(`${id}-t3`, 'sleep 99')]],
      [`${id}-7`, 'user', [answer(`${id}-t3`, 'stopped')]],
      [`${id}-8`, 'user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]],
    ]);
  }
  write('clean', 20, [['clean-1', 'user', 'nothing here']]);
  await writeCodexForks();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex, hasUnscannedFiles } = await import('../src/data/indexing/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await scanAll({ reindex, hasUnscannedFiles });
  base = await app.listen({ port: 0, host: '127.0.0.1' });

  const { createMcpServer } = await import('../src/agent/mcp.js');
  const { ApiClient } = await import('../src/agent/api-client.js');
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([client.connect(ct), createMcpServer({ resolveClient: async () => new ApiClient(base) }).connect(st)]);
});
afterAll(async () => {
  await client?.close();
  await app?.close();
  await (await import('../src/db/duckdb.js')).closeConnection();
  vi.restoreAllMocks();
});

const get = async <T>(url: string): Promise<T> => {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
};
const insights = (agent = 'claude-code', range = RANGE): Promise<InsightsResponse> =>
  get(`/api/analytics/insights?agent=${agent}&${range}`);
const codex = (): Promise<InsightsResponse> => insights('codex', new URLSearchParams(LATER).toString());
const leak = (r: InsightsResponse, kind: keyof typeof SECRET_LABELS): InsightFinding =>
  r.findings.find((f) => f.detector === 'leaked-secrets' && f.title.startsWith(`${SECRET_LABELS[kind]} in `))!;
const marks = async (): Promise<Map<string, SessionMeta['secrets']>> =>
  new Map((await get<SessionMeta[]>('/api/sessions?limit=500')).map((s) => [s.id, s.secrets]));
const expectNoValue = (text: string): void => expect(ALL.filter((secret) => text.includes(secret))).toEqual([]);

describe('a session', () => {
  it('carries its mark in the list and on its page, also as a fork, and none when it is clean', async () => {
    const list = await marks();
    for (const id of ['main', 'fork']) {
      const page = await get<SessionDetailResponse>(`/api/sessions/${id}`);
      expect(list.get(id)).toEqual({ found: 3 });
      expect(page.meta.secrets).toEqual({ found: 3 });
      expect(page.secrets!.map((s) => [s.uuid, s.kind, s.place])).toEqual([
        ['main-1', 'github-token', 'user'], ['main-2', 'github-token', 'tool_input'], ['main-3', 'github-token', 'tool_output'],
      ]);
      expectNoValue(JSON.stringify([page.secrets, page.meta.secrets, list.get(id)]));
    }
    expect(list.has('clean')).toBe(true);
    expect(list.get('clean')).toBeUndefined();
    const clean = await get<SessionDetailResponse>('/api/sessions/clean');
    expect([clean.secrets, clean.meta.secrets]).toEqual([undefined, undefined]);
  });

  it('of an agent that gives copies new uuids carries its mark too', async () => {
    const list = await marks();
    for (const n of [100, 200, 300, 600, 620]) expect(list.get(v7(n)), v7(n)).toEqual({ found: 1 });
  });

  it('changes its fingerprint when a scan finds something, so that an open page loads again', async () => {
    const { computeSessionFingerprint } = await import('../src/data/sessions/fingerprint.js');
    const { getConnection } = await import('../src/db/duckdb.js');
    const conn = await getConnection();
    const { fingerprint } = (await computeSessionFingerprint('main'))!;
    await conn.run(`CREATE TEMP TABLE kept AS FROM secret_findings WHERE session_id = 'main'`);
    await conn.run(`DELETE FROM secret_findings WHERE session_id = 'main'`);
    const before = (await computeSessionFingerprint('main'))!.fingerprint;
    await conn.run('INSERT INTO secret_findings FROM kept');
    expect(before).not.toBe(fingerprint);
    expect((await computeSessionFingerprint('main'))!.fingerprint).toBe(fingerprint);
  });
});

describe('the insight about leaked secrets', () => {
  it('counts the messages that a fork repeats once', async () => {
    const found = leak(await insights(), 'github-token');
    expect(found).toMatchObject({ occurrences: 3, sessions: 1 });
    expect(new Set(found.evidence.map((e) => e.sessionId))).toEqual(new Set(['main']));
  });

  it('counts the same secret in two sessions that are no forks twice', async () => {
    expect(leak(await insights(), 'sendgrid-key')).toMatchObject({ occurrences: 2, sessions: 2 });
  });

  it('counts copies with new uuids once, also those of a fork of a fork', async () => {
    const found = leak(await codex(), 'npm-token');
    expect(found).toMatchObject({ occurrences: 1, sessions: 1 });
    expect(found.evidence.map((e) => e.sessionId)).toEqual([v7(100)]);
  });

  it('counts copies with new uuids once when the original is gone', async () => {
    expect(leak(await codex(), 'gitlab-token')).toMatchObject({ occurrences: 1, sessions: 1 });
  });

  it('counts a copy once that a subagent of the same session starts with', async () => {
    expect(leak(await codex(), 'stripe-key')).toMatchObject({ occurrences: 1, sessions: 1 });
  });

  it('says where each secret is, without its value', async () => {
    const found = leak(await insights(), 'github-token');
    expect(found.detail).toMatch(/user turn/);
    expect(found.detail).toMatch(/tool input/);
    expect(found.detail).toMatch(/tool output/);
    expect(found.evidence.every((e) => e.uuid && e.detail?.includes('…'))).toBe(true);
    expect(found.evidence.some((e) => e.title?.includes('please'))).toBe(true);
    expectNoValue(JSON.stringify(found));
  });

  it('is listed without a note once everything is scanned', async () => {
    expect((await insights()).detectors.find((d) => d.detector === 'leaked-secrets')).toEqual({ detector: 'leaked-secrets', available: true });
  });
});

describe('no output holds a value', () => {
  it('fires the other detectors too, which these tests rely on', async () => {
    const fired = new Set((await insights()).findings.map((f) => f.detector));
    for (const d of ['leaked-secrets', 'repeated-tool-error', 'denied-calls', 'interrupts']) expect(fired).toContain(d);
  });

  it('in the evidence titles of the whole response', async () => {
    const titles = (await insights()).findings.flatMap((f) => f.evidence.map((e) => `${f.detector}: ${e.title}`));
    expect(titles.length).toBeGreaterThan(5);
    expect(titles.filter((t) => ALL.some((secret) => t.includes(secret)))).toEqual([]);
  });

  it('in what the response quotes from a failed tool', async () => {
    const errors = (await insights()).findings.filter((f) => f.detector === 'repeated-tool-error');
    expect(errors.map((f) => f.title).join()).toContain('Error: the key');
    expectNoValue(JSON.stringify(errors.map(({ title, detail, evidence }) => [title, detail, evidence.map((e) => e.detail)])));
  });

  it.each(['json', 'text'])('in `claudescope insights` as %s', async (form) => {
    const { queryInsights } = await import('../src/agent/query.js');
    const { ApiClient } = await import('../src/agent/api-client.js');
    const text = await queryInsights(new ApiClient(base), { agent: 'claude-code', ...WINDOW, json: form === 'json' });
    expect(text).toContain(SECRET_LABELS['github-token']);
    expectNoValue(text);
  });

  it('in the MCP tool get_insights', async () => {
    const res = await client.callTool({ name: 'get_insights', arguments: { agent: 'claude-code', from: WINDOW.from, to: WINDOW.to } });
    const text = (res as { content: { text: string }[] }).content.map((c) => c.text).join('\n');
    expect(text).toContain(SECRET_LABELS['github-token']);
    expectNoValue(text);
  });

  it('in the log', () => {
    expectNoValue(logged);
  });
});

// Last, as it takes the scans away.
describe('while a session is not scanned', () => {
  it('says so in the list, on its page, in the insights, on the command line and over MCP', async () => {
    const { getConnection, closeConnection } = await import('../src/db/duckdb.js');
    const { reindex } = await import('../src/data/indexing/index.js');
    await (await getConnection()).run(`UPDATE secret_scans SET revision = 'earlier' WHERE file_path LIKE '%clean.jsonl'`);
    await (await getConnection()).run(`UPDATE secret_scans SET revision = 'earlier' WHERE file_path LIKE '%main.jsonl'`);
    await closeConnection();

    const { computeSessionFingerprint } = await import('../src/data/sessions/fingerprint.js');
    const fingerprints = async (): Promise<string[]> =>
      Promise.all(['clean', 'main'].map(async (id) => (await computeSessionFingerprint(id))!.fingerprint));
    const waiting = await fingerprints();
    expect((await marks()).get('clean')).toEqual({ found: 0, notScanned: true });
    expect((await marks()).get('main')).toEqual({ found: 3, notScanned: true });
    expect((await marks()).get('fork')).toEqual({ found: 3 });
    expect((await get<SessionDetailResponse>('/api/sessions/clean')).meta.secrets).toEqual({ found: 0, notScanned: true });
    const status = (await insights()).detectors.find((d) => d.detector === 'leaked-secrets')!;
    expect(status).toMatchObject({ available: true, note: expect.stringContaining('2 sessions') });

    const { queryInsights } = await import('../src/agent/query.js');
    const { ApiClient } = await import('../src/agent/api-client.js');
    expect(await queryInsights(new ApiClient(base), { agent: 'claude-code', ...WINDOW })).toContain(status.note);
    const res = await client.callTool({ name: 'get_insights', arguments: { agent: 'claude-code', from: WINDOW.from, to: WINDOW.to } });
    expect(JSON.stringify(res)).toContain(status.note);

    await reindex();
    expect((await marks()).get('clean')).toBeUndefined();
    // Both found nothing new, but an open page has to drop its note.
    const complete = await fingerprints();
    expect(complete[0]).not.toBe(waiting[0]);
    expect(complete[1]).not.toBe(waiting[1]);
    expect((await insights()).detectors.find((d) => d.detector === 'leaked-secrets')).not.toHaveProperty('note');
  });
});
