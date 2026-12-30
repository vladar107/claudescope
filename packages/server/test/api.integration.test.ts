import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SearchResult } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-it-'));
const projectsDir = join(work, 'projects');
const dbPath = join(work, 'index.duckdb');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = dbPath;
process.env.CLAUDESCOPE_HOME = join(work, 'home');

function writeFixtures(): string[] {
  const projA = join(projectsDir, 'enc-projA');
  const projB = join(projectsDir, 'enc-projB');
  const subA = join(projA, 'sessA', 'subagents');
  const wfA = join(subA, 'workflows', 'wf_int1');
  mkdirSync(wfA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  const baseA = { sessionId: 'sessA', cwd: '/tmp/projA', gitBranch: 'main', version: '2.1.0' };
  const sessA = join(projA, 'sessA.jsonl');
  writeFileSync(
    sessA,
    jsonl([
      { type: 'ai-title', sessionId: 'sessA', aiTitle: 'Session A' },
      { ...baseA, type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'please find the needle in this haystack' } },
      { ...baseA, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'on it' }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } },
      { ...baseA, type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-01-01T10:00:10.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'Explore the code', subagent_type: 'Explore', prompt: 'explore please' } }, { type: 'tool_use', id: 'tu_prompt', name: 'Task', input: { description: 'Inspect fallback', subagent_type: 'Explore', prompt: 'inspect through exact prompt\nwith full details' } }], usage: { input_tokens: 20, output_tokens: 10 } } },
      { ...baseA, type: 'user', uuid: 'u2', parentUuid: 'a2', timestamp: '2026-01-01T10:00:30.000Z', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_agent', content: 'exploration finished' }] } },
      { ...baseA, type: 'assistant', uuid: 'a3', parentUuid: 'u2', timestamp: '2026-01-01T10:00:35.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: 'tu_wf', name: 'Workflow', input: { script: '...' } }], usage: { input_tokens: 30, output_tokens: 15 } } },
      { ...baseA, type: 'user', uuid: 'u3', parentUuid: 'a3', timestamp: '2026-01-01T10:02:00.000Z', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_wf', content: 'Workflow launched. Run ID: wf_int1 — done.' }] } },
      { type: 'pr-link', sessionId: 'sessA', prNumber: 7, prRepository: 'me/repo', prUrl: 'https://example/pr/7' },
      { type: 'pr-link', sessionId: 'sessA', prNumber: 3, prRepository: 'me/repo', prUrl: 'https://example/pr/3' },
      { type: 'pr-link', sessionId: 'sessA', prNumber: 9, prRepository: 'me/repo', prUrl: 'javascript:alert(1)' },
    ]),
  );

  const subBase = { sessionId: 'sessA', cwd: '/tmp/projA', isSidechain: true };
  const agentA = join(subA, 'agent-aaaa.jsonl');
  writeFileSync(agentA, jsonl([
    { ...subBase, type: 'user', uuid: 'sa-u1', parentUuid: null, agentId: 'aaaa', timestamp: '2026-01-01T10:00:12.000Z', message: { role: 'user', content: 'explore please' } },
    { ...subBase, type: 'assistant', uuid: 'sa-a1', parentUuid: 'sa-u1', agentId: 'aaaa', timestamp: '2026-01-01T10:00:20.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'a pattern longer than ten' } }], usage: { input_tokens: 40, output_tokens: 20 } } },
  ]));
  writeFileSync(join(subA, 'agent-aaaa.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Explore the code' }));

  const agentP = join(subA, 'agent-pppp.jsonl');
  writeFileSync(agentP, jsonl([
    { ...subBase, type: 'user', uuid: 'sp-u1', parentUuid: null, agentId: 'pppp', timestamp: '2026-01-01T10:00:13.000Z', message: { role: 'user', content: 'inspect through exact prompt\nwith full details' } },
    { ...subBase, type: 'assistant', uuid: 'sp-a1', parentUuid: 'sp-u1', agentId: 'pppp', timestamp: '2026-01-01T10:00:21.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'inspected' }], usage: { input_tokens: 15, output_tokens: 5 } } },
  ]));

  const agentW = join(wfA, 'agent-wwww.jsonl');
  writeFileSync(agentW, jsonl([
    { ...subBase, type: 'user', uuid: 'sw-u1', parentUuid: null, agentId: 'wwww', timestamp: '2026-01-01T10:00:40.000Z', message: { role: 'user', content: 'Build the dashboard component' } },
    { ...subBase, type: 'assistant', uuid: 'sw-a1', parentUuid: 'sw-u1', agentId: 'wwww', timestamp: '2026-01-01T10:01:00.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'built' }], usage: { input_tokens: 60, output_tokens: 30 } } },
  ]));
  writeFileSync(join(wfA, 'agent-wwww.meta.json'), JSON.stringify({ agentType: 'workflow-subagent' }));

  const sessB = join(projB, 'sessB.jsonl');
  const sessBLines = [
    JSON.stringify({ type: 'ai-title', sessionId: 'sessB', aiTitle: 'Session B' }),
    JSON.stringify({ type: 'user', sessionId: 'sessB', uuid: 'b-u1', parentUuid: null, cwd: '/tmp/projB', gitBranch: 'feat/other', timestamp: '2026-01-02T09:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'hello from project B' } }),
    '{"type":"assistant","sessionId":"sessB","message":{"role":"assistant","content":"C:\\path\\to"}}',
    JSON.stringify({ type: 'assistant', sessionId: 'sessB', uuid: 'b-a1', parentUuid: 'b-u1', cwd: '/tmp/projB', gitBranch: 'feat/other', timestamp: '2026-01-02T09:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-7', content: [{ type: 'text', text: 'hi B' }], usage: { input_tokens: 200, output_tokens: 100 } } }),
  ];
  writeFileSync(sessB, sessBLines.join('\n') + '\n');

  return [sessA, agentA, join(subA, 'agent-aaaa.meta.json'), agentP, agentW, join(wfA, 'agent-wwww.meta.json'), sessB];
}

let app: FastifyInstance;
let fixtureFiles: string[];
let projAId: string;
let projBId: string;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  fixtureFiles = writeFixtures();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  const { projectIdFromCwd } = await import('../src/data/projects/id.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  projAId = projectIdFromCwd('/tmp/projA');
  projBId = projectIdFromCwd('/tmp/projB');

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = async (url: string) => app.inject({ method: 'GET', url });

describe('GET /api/health', () => {
  it('reports ready after indexing', async () => {
    const res = await get('/api/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', ready: true });
  });
});

describe('GET /api/projects', () => {
  it('returns one entry per distinct cwd with token/cost totals', async () => {
    const projects = (await get('/api/projects')).json();
    expect(projects).toHaveLength(2);
    const ids = projects.map((p: { id: string }) => p.id).sort();
    expect(ids).toEqual([projAId, projBId].sort());
    const total = projects.reduce((n: number, p: { totalTokens: number }) => n + p.totalTokens, 0);
    expect(total).toBeGreaterThan(0);
    expect(projects.every((p: { totalCostUsd: number }) => p.totalCostUsd >= 0)).toBe(true);
  });
});

describe('GET /api/sessions', () => {
  it('lists both sessions (subagent files fold into their parent session)', async () => {
    const sessions = (await get('/api/sessions')).json();
    expect(sessions.map((s: { id: string }) => s.id).sort()).toEqual(['sessA', 'sessB']);
    const a = sessions.find((s: { id: string }) => s.id === 'sessA');
    expect(a).toMatchObject({ title: 'Session A', hasSidechain: true, prUrl: 'https://example/pr/7', connectorId: 'claude-code' });
    const own = fixtureFiles.filter((f) => f.endsWith('.jsonl') && !f.endsWith('sessB.jsonl'));
    expect(a.sizeBytes).toBe(own.reduce((n, f) => n + statSync(f).size, 0));
  });

  it('filters by project id', async () => {
    const sessions = (await get(`/api/sessions?project=${projBId}`)).json();
    expect(sessions.map((s: { id: string }) => s.id)).toEqual(['sessB']);
  });

  it('filters by exact git branch', async () => {
    const feat = (await get('/api/sessions?branch=feat%2Fother')).json();
    expect(feat.map((s: { id: string }) => s.id)).toEqual(['sessB']);
    const main = (await get('/api/sessions?branch=main')).json();
    expect(main.map((s: { id: string }) => s.id)).toEqual(['sessA']);
    expect((await get('/api/sessions?branch=feat')).json()).toHaveLength(0);
    expect((await get('/api/sessions?branch=nope')).json()).toHaveLength(0);
  });

  it('caps the list with limit; a bogus limit is ignored', async () => {
    expect((await get('/api/sessions?limit=1')).json()).toHaveLength(1);
    expect((await get('/api/sessions?limit=bogus')).json()).toHaveLength(2);
  });

  it('indexes a session despite a malformed line in its transcript', async () => {
    const detail = (await get('/api/sessions/sessB')).json();
    expect(detail.meta.id).toBe('sessB');
    expect(detail.thread.map((t: { role: string }) => t.role)).toEqual(['user', 'assistant']);
  });
});

describe('GET /api/sessions/:id', () => {
  it('assembles the main thread without inlining sidechain turns', async () => {
    const detail = (await get('/api/sessions/sessA')).json();
    expect(detail.meta.id).toBe('sessA');
    expect(detail.thread.every((t: { isSidechain: boolean }) => !t.isSidechain)).toBe(true);
  });

  it('returns subagents linked to their spawn points (Agent + Task + Workflow)', async () => {
    const detail = (await get('/api/sessions/sessA')).json();
    expect(detail.subagents).toHaveLength(3);

    const explore = detail.subagents.find((s: { agentType: string }) => s.agentType === 'Explore');
    expect(explore.toolUseId).toBe('tu_agent');
    expect(explore.description).toBe('Explore the code');

    const promptFallback = detail.subagents.find((s: { agentId: string }) => s.agentId === 'pppp');
    expect(promptFallback.toolUseId).toBe('tu_prompt');
    expect(promptFallback.description).toBe('inspect through exact prompt');

    const wf = detail.subagents.find((s: { agentType: string }) => s.agentType === 'workflow-subagent');
    expect(wf.toolUseId).toBe('tu_wf');
    expect(wf.description).toBe('Build the dashboard component');

    const uuids = new Set(detail.thread.map((t: { uuid: string }) => t.uuid));
    for (const s of detail.subagents) expect(uuids.has(s.spawnUuid)).toBe(true);
  });

  it('404s on an unknown session', async () => {
    expect((await get('/api/sessions/does-not-exist')).statusCode).toBe(404);
  });

  it('attaches resume/fork commands for a Claude session', async () => {
    const detail = (await get('/api/sessions/sessA')).json();
    expect(detail.resume).toEqual({
      cwd: '/tmp/projA',
      resumeCommand: 'cd /tmp/projA && claude --resume sessA',
      forkCommand: 'cd /tmp/projA && claude --resume sessA --fork-session',
    });
  });
});

describe('GET /api/sessions/:id — windowing (agent/CLI consumers)', () => {
  it('no windowing params → full thread and no window object (the web path)', async () => {
    const detail = (await get('/api/sessions/sessA')).json();
    expect(detail.window).toBeUndefined();
    expect(detail.subagents).toHaveLength(3);
  });

  it('windows around a uuid and keeps only subagents spawned inside the slice', async () => {
    const full = (await get('/api/sessions/sessA')).json();
    const detail = (await get('/api/sessions/sessA?around=a3&radius=0')).json();
    expect(detail.window).toEqual({ offset: expect.any(Number), limit: 1, total: full.thread.length, anchorFound: true });
    expect(detail.thread.map((t: { uuid: string }) => t.uuid)).toEqual(['a3']);
    expect(detail.subagents.map((s: { toolUseId: string }) => s.toolUseId)).toEqual(['tu_wf']);
  });

  it('an around uuid living inside a subagent resolves to its spawn turn', async () => {
    const detail = (await get('/api/sessions/sessA?around=sa-a1&radius=0')).json();
    expect(detail.window.anchorFound).toBe(true);
    expect(detail.thread.map((t: { uuid: string }) => t.uuid)).toEqual(['a2']);
  });

  it('an unknown around uuid falls back to the start with anchorFound=false', async () => {
    const detail = (await get('/api/sessions/sessA?around=nope&radius=1')).json();
    expect(detail.window).toMatchObject({ offset: 0, anchorFound: false });
  });

  it('offset/limit slices the thread and reports the window', async () => {
    const full = (await get('/api/sessions/sessA')).json();
    const detail = (await get('/api/sessions/sessA?offset=1&limit=2')).json();
    expect(detail.window).toEqual({ offset: 1, limit: 2, total: full.thread.length });
    expect(detail.thread.map((t: { uuid: string }) => t.uuid)).toEqual(
      full.thread.slice(1, 3).map((t: { uuid: string }) => t.uuid),
    );
  });

  it('tail returns the last N turns', async () => {
    const full = (await get('/api/sessions/sessA')).json();
    const total = full.thread.length;
    const detail = (await get('/api/sessions/sessA?tail=2')).json();
    expect(detail.window).toEqual({ offset: total - 2, limit: 2, total });
    expect(detail.thread.map((t: { uuid: string }) => t.uuid)).toEqual(
      full.thread.slice(-2).map((t: { uuid: string }) => t.uuid),
    );
  });

  it('tail combined with offset/limit/around is a 400', async () => {
    expect((await get('/api/sessions/sessA?tail=1&offset=0')).statusCode).toBe(400);
    expect((await get('/api/sessions/sessA?tail=1&limit=2')).statusCode).toBe(400);
    expect((await get('/api/sessions/sessA?tail=1&around=a1')).statusCode).toBe(400);
    expect((await get('/api/sessions/does-not-exist?tail=1&offset=0')).statusCode).toBe(400);
  });

  it('maxToolChars truncates tool payloads without adding a window', async () => {
    const detail = (await get('/api/sessions/sessA?maxToolChars=10')).json();
    expect(detail.window).toBeUndefined();
    const texts = detail.thread.flatMap((t: { blocks: { kind: string; result?: { content: { type: string; text?: string }[] } }[] }) =>
      t.blocks
        .filter((b) => b.kind === 'tool' && b.result)
        .flatMap((b) => b.result!.content.filter((c) => c.type === 'text').map((c) => c.text!)),
    );
    expect(texts.some((s: string) => s.includes('[truncated,'))).toBe(true);
    const explore = detail.subagents.find((s: { agentId: string }) => s.agentId === 'aaaa');
    expect(explore.thread[1].blocks[0].input.pattern).toContain('[truncated,');
  });
});

describe('GET /api/search', () => {
  it('finds a session by full-text content', async () => {
    const { sessions: results } = (await get('/api/search?q=needle')).json();
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'sessA')).toBe(true);
  });

  it('format=plain drops the <mark> markup; the default keeps it', async () => {
    const html = (await get('/api/search?q=needle')).json();
    expect(html.sessions[0].snippet).toContain('<mark>needle</mark>');
    const plain = (await get('/api/search?q=needle&format=plain')).json();
    expect(plain.sessions[0].snippet).toContain('needle');
    expect(plain.sessions[0].snippet).not.toContain('<mark>');
  });
});

describe('GET /api/search filters', () => {
  const found = async (query: string): Promise<string[]> => {
    const sessions: SearchResult[] = (await get(`/api/search?${query}`)).json().sessions;
    for (const s of sessions) expect(s.matchCount, query).toBe(1 + s.moreMatches.length);
    return sessions.flatMap((s) => [s, ...s.moreMatches]).map((m) => m.messageUuid).sort();
  };

  describe.each([['ranked', ''], ['literal', '&literal=true']])('%s', (_mode, mode) => {
    it('keeps only the asked role', async () => {
      expect(await found(`q=inspect${mode}`)).toEqual(['sp-a1', 'sp-u1']);
      expect(await found(`q=inspect${mode}&type=user`)).toEqual(['sp-u1']);
      expect(await found(`q=inspect${mode}&type=assistant`)).toEqual(['sp-a1']);
    });

    it('keeps only the asked project, and nothing for an unknown one', async () => {
      expect(await found(`q=dashboard${mode}&project=${projAId}`)).toEqual(['sw-u1']);
      expect(await found(`q=dashboard${mode}&project=${projBId}`)).toEqual([]);
      expect(await found(`q=dashboard${mode}&project=nope`)).toEqual([]);
    });
  });
});

describe('GET /api/analytics', () => {
  it('groups by model, the most expensive first, with totals over all rows', async () => {
    const { rows, totals } = (await get('/api/analytics?groupBy=model')).json();
    expect(rows.map((r: { key: string }) => r.key)).toEqual(['claude-opus-4-8', 'claude-opus-4-7']);
    expect(rows[0]).toMatchObject({ inputTokens: 265, outputTokens: 130, cacheReadTokens: 10, cacheCreationTokens: 5, totalTokens: 410, messageCount: 6 });
    expect(rows[0].cacheHitRatio).toBeCloseTo(10 / (10 + 5 + 265), 12);
    expect(totals).toMatchObject({ inputTokens: 465, outputTokens: 230, cacheReadTokens: 10, cacheCreationTokens: 5, totalTokens: 710, messageCount: 7 });
    expect(totals.cacheHitRatio).toBeCloseTo(10 / (10 + 5 + 465), 12);
    expect(totals.costUsd).toBeCloseTo(rows[0].costUsd + rows[1].costUsd, 12);
  });

  it('groups by project using ids that match /api/projects', async () => {
    const projectIds = new Set(
      (await get('/api/projects')).json().map((p: { id: string }) => p.id),
    );
    const { rows } = (await get('/api/analytics?groupBy=project')).json();
    expect(rows.length).toBe(projectIds.size);
    for (const r of rows) expect(projectIds.has(r.key)).toBe(true);
  });
});

describe('DTO completeness (alias-drift guard)', () => {
  it('/api/sessions populates every SessionMeta field for sessA', async () => {
    const sessions = (await get('/api/sessions')).json();
    const a = sessions.find((s: { id: string }) => s.id === 'sessA');
    expect(a).toMatchObject({
      id: 'sessA',
      projectId: projAId,
      title: 'Session A',
      connectorId: 'claude-code',
      hasSidechain: true,
      prUrl: 'https://example/pr/7',
      gitBranch: 'main',
    });
    expect(a.projectDisplayName.length).toBeGreaterThan(0);
    expect(a.startedAt.length).toBeGreaterThan(0);
    expect(a.endedAt.length).toBeGreaterThan(0);
    expect(a.messageCount).toBeGreaterThan(0);
    expect(a.toolCallCount).toBeGreaterThan(0);
    expect(a.totalTokens).toBeGreaterThan(0);
    expect(a.totalCostUsd).toBeGreaterThanOrEqual(0);
    expect(a.models.length).toBeGreaterThan(0);
  });

  it('/api/projects populates every ProjectMeta field', async () => {
    const projects = (await get('/api/projects')).json();
    const a = projects.find((p: { id: string }) => p.id === projAId);
    expect(a.cwd.length).toBeGreaterThan(0);
    expect(a.displayName.length).toBeGreaterThan(0);
    expect(a.sessionCount).toBeGreaterThan(0);
    expect(a.totalTokens).toBeGreaterThan(0);
    expect(a.totalCostUsd).toBeGreaterThanOrEqual(0);
    expect(a.lastActive.length).toBeGreaterThan(0);
    expect(a.connectorIds.length).toBeGreaterThan(0);
    expect(a.agents.length).toBeGreaterThan(0);
    expect(a.agents[0].connectorId.length).toBeGreaterThan(0);
    expect(a.agents[0].sessionCount).toBeGreaterThan(0);
  });

  it('/api/analytics populates every AnalyticsRow field', async () => {
    const { rows } = (await get('/api/analytics?groupBy=model')).json();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.key.length).toBeGreaterThan(0);
      expect(r.totalTokens).toBe(
        r.inputTokens + r.outputTokens + r.cacheCreationTokens + r.cacheReadTokens,
      );
      expect(r.messageCount).toBeGreaterThan(0);
      expect(Number.isFinite(r.costUsd)).toBe(true);
      expect(Number.isFinite(r.cacheHitRatio)).toBe(true);
    }
    expect(rows.some((r: { inputTokens: number }) => r.inputTokens > 0)).toBe(true);
    expect(rows.some((r: { outputTokens: number }) => r.outputTokens > 0)).toBe(true);
  });

  it('/api/search populates every SearchResult field', async () => {
    const { sessions: results } = (await get('/api/search?q=inspect')).json();
    const hit = results.find((r: { sessionId: string }) => r.sessionId === 'sessA');
    expect(hit.messageUuid.length).toBeGreaterThan(0);
    expect(hit.projectId).toBe(projAId);
    expect(hit.title).toBe('Session A');
    expect(hit.role.length).toBeGreaterThan(0);
    expect(hit.snippet.length).toBeGreaterThan(0);
    expect(Number.isFinite(hit.score)).toBe(true);
    expect(hit.matchCount).toBe(2);
    expect(hit.moreMatches).toEqual([
      { messageUuid: expect.any(String), role: expect.stringMatching(/^(user|assistant)$/), snippet: expect.stringContaining('<mark>'), score: expect.any(Number) },
    ]);
    expect(hit.moreMatches[0].messageUuid).not.toBe(hit.messageUuid);
  });
});

describe('POST /api/reindex', () => {
  it('is incremental and reports zero changes on a clean re-run', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/reindex' });
    expect(res.statusCode).toBe(200);
    expect(res.json().reindexed).toBe(0);
  });

  it('bumps health dataVersion only when a pass changed data', async () => {
    const v0 = (await get('/api/health')).json().dataVersion;
    expect(typeof v0).toBe('number');

    await app.inject({ method: 'POST', url: '/api/reindex' });
    expect((await get('/api/health')).json().dataVersion).toBe(v0);

    appendFileSync(fixtureFiles[0]!, '\n');
    await app.inject({ method: 'POST', url: '/api/reindex' });
    expect((await get('/api/health')).json().dataVersion).not.toBe(v0);
  });
});

describe('stale aux row cleanup', () => {
  it('clears a stale ai-title when the line is removed from the transcript', async () => {
    const { reindex } = await import('../src/data/indexing/index.js');

    const projC = join(projectsDir, 'enc-projC');
    mkdirSync(projC, { recursive: true });
    const sessC = join(projC, 'sessC.jsonl');
    writeFileSync(
      sessC,
      jsonl([
        { type: 'ai-title', sessionId: 'sessC', aiTitle: 'AI Generated Title' },
        { type: 'user', sessionId: 'sessC', uuid: 'c-u1', parentUuid: null, cwd: '/tmp/projC', timestamp: '2026-03-01T08:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'first user message for sessC' } },
        { type: 'assistant', sessionId: 'sessC', uuid: 'c-a1', parentUuid: 'c-u1', cwd: '/tmp/projC', timestamp: '2026-03-01T08:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'reply C' }], usage: { input_tokens: 10, output_tokens: 5 } } },
      ]),
    );

    await reindex();

    const before = (await get('/api/sessions/sessC')).json();
    expect(before.meta.title).toBe('AI Generated Title');
    expect(before.meta.titleDerived).toBeFalsy();

    writeFileSync(
      sessC,
      jsonl([
        { type: 'user', sessionId: 'sessC', uuid: 'c-u1', parentUuid: null, cwd: '/tmp/projC', timestamp: '2026-03-01T08:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'first user message for sessC' } },
        { type: 'assistant', sessionId: 'sessC', uuid: 'c-a1', parentUuid: 'c-u1', cwd: '/tmp/projC', timestamp: '2026-03-01T08:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'reply C' }], usage: { input_tokens: 10, output_tokens: 5 } } },
      ]),
    );

    await reindex();

    const after = (await get('/api/sessions/sessC')).json();
    expect(after.meta.title).not.toBe('AI Generated Title');
    expect(after.meta.title).toContain('first user message for sessC');
    expect(after.meta.titleDerived).toBe(true);
  });
});

describe('read-only guarantee', () => {
  it('never modifies the source transcripts', async () => {
    const before = fixtureFiles.map((f) => statSync(f));
    await get('/api/sessions/sessA');
    await get('/api/search?q=needle');
    await app.inject({ method: 'POST', url: '/api/reindex' });
    fixtureFiles.forEach((f, i) => {
      const after = statSync(f);
      expect(after.size).toBe(before[i]!.size);
      expect(after.mtimeMs).toBe(before[i]!.mtimeMs);
    });
  });
});
