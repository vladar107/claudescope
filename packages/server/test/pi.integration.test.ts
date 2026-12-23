import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-pi-'));
const piDir = join(work, 'pi');

process.env.PI_SESSIONS_DIR = piDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const ts = (s: number) => `2026-06-15T10:00:${String(s).padStart(2, '0')}.000Z`;
const ts2 = (s: number) => `2026-06-15T11:00:${String(s).padStart(2, '0')}.000Z`;
const ts3 = (s: number) => `2026-06-15T13:00:${String(s).padStart(2, '0')}.000Z`;
const ts4 = (s: number) => `2026-06-15T14:00:${String(s).padStart(2, '0')}.000Z`;
const ts5 = (s: number) => `2026-06-15T15:00:${String(s).padStart(2, '0')}.000Z`;

const CALL_A = 'call_AAA|fc_aaa';
const CALL_B = 'call_BBB|fc_bbb';
const CALL_C = 'call_CCC|fc_ccc';
const CALL_D = 'call_DDD|fc_ddd';
const CALL_M = 'call_MMM|fc_mmm';
const CALL_S = 'call_SSS|fc_sss';
const SCOUT_TASK = 'Map the cave system\nCover every passage.';
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function writeSession(): string {
  const dir = join(piDir, '--tmp-piproj--');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '2026-06-15T10-00-00-000Z_019eca90-8e90-7467-bfdf-365232b0c66b.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session', version: 3, id: 'pi-sess-1', timestamp: ts(0), cwd: '/tmp/piproj' },
      { type: 'model_change', id: 'mc1', parentId: null, timestamp: ts(0), provider: 'openai-codex', modelId: 'gpt-5.4-mini' },
      { type: 'thinking_level_change', id: 'tl1', parentId: 'mc1', timestamp: ts(0), thinkingLevel: 'high' },
      { type: 'message', id: 'u1', parentId: 'tl1', timestamp: ts(1), message: { role: 'user', content: [{ type: 'text', text: 'find the needle in this pi haystack' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [
          { type: 'thinking', thinking: 'let me search the haystack', thinkingSignature: '{"id":"rs_enc"}' },
          { type: 'toolCall', id: CALL_A, name: 'bash', arguments: { command: 'grep needle', timeout: 10 } },
          { type: 'toolCall', id: CALL_B, name: 'edit', arguments: { path: '/tmp/piproj/hay.txt', edits: [{ oldText: 'hay', newText: 'needle' }] } },
          { type: 'toolCall', id: CALL_C, name: 'read', arguments: { path: '/tmp/pi-clipboard-x.png' } },
          { type: 'toolCall', id: CALL_D, name: 'bash', arguments: { command: 'npm run build' } },
        ],
        usage: { input: 1000, output: 300, cacheRead: 200, cacheWrite: 0, totalTokens: 1500 },
      } },
      { type: 'message', id: 'tr1', parentId: 'a1', timestamp: ts(3), message: { role: 'toolResult', toolCallId: CALL_A, toolName: 'bash', content: [{ type: 'text', text: 'needle found at line 42' }] } },
      { type: 'message', id: 'tr2', parentId: 'a1', timestamp: ts(3), message: { role: 'toolResult', toolCallId: CALL_B, toolName: 'edit', content: [{ type: 'text', text: 'edited hay.txt' }] } },
      { type: 'message', id: 'tr3', parentId: 'a1', timestamp: ts(3), message: { role: 'toolResult', toolCallId: CALL_C, toolName: 'read', content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', data: PNG_B64, mimeType: 'image/png' }] } },
      { type: 'message', id: 'tr4', parentId: 'a1', timestamp: ts(3), message: { role: 'toolResult', toolCallId: CALL_D, toolName: 'bash', isError: true, content: [{ type: 'text', text: 'sh: vitest: command not found' }] } },
      { type: 'message', id: 'a2', parentId: 'tr2', timestamp: ts(4), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'Found the needle.' }],
        usage: { input: 500, output: 50, cacheRead: 1000, cacheWrite: 0, totalTokens: 1550 },
      } },
    ]),
  );
  return file;
}

function writeSubagentSession(): void {
  const dir = join(piDir, '--tmp-piproj--');
  const base = '2026-06-15T11-00-00-000Z_02aaaaaa-1111-7222-8333-444455556666';
  writeFileSync(
    join(dir, `${base}.jsonl`),
    jsonl([
      { type: 'session', version: 3, id: 'pi-sess-2', timestamp: ts2(0), cwd: '/tmp/piproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: ts2(1), message: { role: 'user', content: [{ type: 'text', text: 'dispatch a scout to map the caves' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts2(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'toolCall', id: CALL_M, name: 'subagent', arguments: { action: 'list' } }],
      } },
      { type: 'message', id: 'tr1', parentId: 'a1', timestamp: ts2(3), message: { role: 'toolResult', toolCallId: CALL_M, toolName: 'subagent', content: [{ type: 'text', text: 'Executable agents:\n- scout' }], details: { mode: 'management', results: [] } } },
      { type: 'message', id: 'a2', parentId: 'tr1', timestamp: ts2(4), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'toolCall', id: CALL_S, name: 'subagent', arguments: { agent: 'scout', task: SCOUT_TASK } }],
      } },
      { type: 'message', id: 'tr2', parentId: 'a2', timestamp: ts2(20), message: { role: 'toolResult', toolCallId: CALL_S, toolName: 'subagent', content: [{ type: 'text', text: '# Cave map\nAll passages covered.' }], details: { mode: 'single', runId: 'run1abc', results: [{ agent: 'scout', task: `${SCOUT_TASK}\n\n---\n**Output requirements**\nreport back` }] } } },
      { type: 'message', id: 'a3', parentId: 'tr2', timestamp: ts2(21), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'The scout mapped the caves.' }],
      } },
    ]),
  );

  const childDir = join(dir, base, 'run1abc', 'run-0');
  mkdirSync(childDir, { recursive: true });
  writeFileSync(
    join(childDir, 'session.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-child-1', timestamp: ts2(10), cwd: '/tmp/piproj' },
      { type: 'message', id: 'cu1', parentId: null, timestamp: ts2(11), message: { role: 'user', content: [{ type: 'text', text: 'Map the cave system' }] } },
      { type: 'message', id: 'ca1', parentId: 'cu1', timestamp: ts2(12), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'Stalactite chamber found in the glowworm grotto.' }],
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      } },
    ]),
  );

  const orphanDir = join(dir, 'no-parent-here', 'runX', 'run-0');
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(
    join(orphanDir, 'session.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-orphan-1', timestamp: ts2(30), cwd: '/tmp/piproj' },
      { type: 'message', id: 'ou1', parentId: null, timestamp: ts2(31), message: { role: 'user', content: [{ type: 'text', text: 'orphan child with no parent' }] } },
    ]),
  );

  const unmatchedDir = join(dir, base, 'run-crashed', 'run-0');
  mkdirSync(unmatchedDir, { recursive: true });
  writeFileSync(
    join(unmatchedDir, 'session.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-child-crashed', timestamp: ts2(25), cwd: '/tmp/piproj' },
      { type: 'message', id: 'xu1', parentId: null, timestamp: ts2(26), message: { role: 'user', content: [{ type: 'text', text: 'abandoned expedition notes' }] } },
    ]),
  );
}

function writeEmptyParentSession(): void {
  const dir = join(piDir, '--tmp-piproj--');
  const base = '2026-06-15T12-00-00-000Z_03bbbbbb-1111-7222-8333-444455556666';
  writeFileSync(
    join(dir, `${base}.jsonl`),
    jsonl([{ type: 'session', version: 3, id: 'pi-empty-parent', timestamp: ts2(40), cwd: '/tmp/piproj' }]),
  );
  const childDir = join(dir, base, 'runZ', 'run-0');
  mkdirSync(childDir, { recursive: true });
  writeFileSync(
    join(childDir, 'session.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-child-2', timestamp: ts2(41), cwd: '/tmp/piproj' },
      { type: 'message', id: 'zu1', parentId: null, timestamp: ts2(42), message: { role: 'user', content: [{ type: 'text', text: 'promoted child speaks for the parent' }] } },
    ]),
  );
}

function writeMixedProviderSession(): void {
  const dir = join(piDir, '--tmp-piproj--');
  writeFileSync(
    join(dir, '2026-06-15T13-00-00-000Z_04cccccc-1111-7222-8333-444455556666.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-sess-3', timestamp: ts3(0), cwd: '/tmp/piproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: ts3(1), message: { role: 'user', content: [{ type: 'text', text: 'mix a local model with a cloud one' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts3(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'lmstudio',
        content: [{ type: 'text', text: 'answered on the local runtime' }],
        usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 1500 },
      } },
      { type: 'message', id: 'a2', parentId: 'a1', timestamp: ts3(3), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'answered on the cloud model' }],
        usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 },
      } },
    ]),
  );
}

function writeCompactionSession(): void {
  const dir = join(piDir, '--tmp-piproj--');
  writeFileSync(
    join(dir, '2026-06-15T14-00-00-000Z_05dddddd-1111-7222-8333-444455556666.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-compact-1', timestamp: ts4(0), cwd: '/tmp/piproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: ts4(1), message: { role: 'user', content: [{ type: 'text', text: 'grind through the long haul' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts4(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'context is filling up' }],
        usage: { input: 90000, output: 400, cacheRead: 30000, cacheWrite: 0, totalTokens: 120400 },
      } },
      { type: 'compaction', id: 'cmp1', parentId: 'a1', timestamp: ts4(3), summary: 'squeezed the long haul into this', firstKeptEntryId: 'u2', tokensBefore: 123456 },
      { type: 'branch_summary', id: 'bs1', parentId: 'cmp1', timestamp: ts4(4), summary: 'a branch digest, not a compaction' },
      { type: 'message', id: 'u2', parentId: 'cmp1', timestamp: ts4(5), message: { role: 'user', content: [{ type: 'text', text: 'carry on from the summary' }] } },
      { type: 'message', id: 'a2', parentId: 'u2', timestamp: ts4(6), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'text', text: 'resumed with room to spare' }],
        usage: { input: 9000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 9100 },
      } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let getConnection: typeof import('../src/db/duckdb.js').getConnection;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;

beforeAll(async () => {
  writeSession();
  writeSubagentSession();
  writeEmptyParentSession();
  writeMixedProviderSession();
  writeCompactionSession();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ getConnection, queryRows, closeConnection } = await import('../src/db/duckdb.js'));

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

const get = (url: string) => app.inject({ method: 'GET', url });

describe('pi session indexing', () => {
  it('lists the pi sessions with model from the assistant message and a pi agent tag', async () => {
    const sessions = (await get('/api/sessions')).json();
    expect(sessions.map((s: { id: string }) => s.id).sort()).toEqual([
      'pi-compact-1',
      'pi-empty-parent',
      'pi-orphan-1',
      'pi-sess-1',
      'pi-sess-2',
      'pi-sess-3',
    ]);
    const s1 = sessions.find((s: { id: string }) => s.id === 'pi-sess-1');
    expect(s1.models).toContain('gpt-5.4-mini');
    expect(s1.connectorId).toBe('pi');
    expect(s1.title).toBe('find the needle in this pi haystack');
  });

  it('tags the project with its agent and groups analytics by agent', async () => {
    const projects = (await get('/api/projects')).json();
    expect(projects[0].connectorIds).toContain('pi');

    const { rows } = (await get('/api/analytics?groupBy=agent')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('pi');
  });

  it('exposes the pi source directory via /api/sources', async () => {
    const sources = (await get('/api/sources')).json();
    expect(sources.some((s: { id: string }) => s.id === 'pi')).toBe(true);
  });

  it('maps usage directly (input excl. cache) and prices gpt-5.4-mini correctly', async () => {
    const s = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'pi-sess-1');
    expect(s.totalTokens).toBe(3050);
    expect(s.totalCostUsd).toBeCloseTo(0.00279, 6);
  });

  it('groups analytics by the pi model id', async () => {
    const { rows } = (await get('/api/analytics?groupBy=model')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('gpt-5.4-mini');
  });

  it('finds the pi session via full-text search', async () => {
    const { sessions: results } = (await get('/api/search?q=needle')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'pi-sess-1')).toBe(true);
  });
});

describe('pi session detail', () => {
  it('renders plaintext thinking, maps pi tools to canonical shapes, and pairs by composite id', async () => {
    const detail = (await get('/api/sessions/pi-sess-1')).json();
    expect(detail.subagents).toEqual([]);

    expect(detail.thread[0]).toMatchObject({ role: 'user', parentUuid: null });

    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const thinking = flat.find((b: Record<string, unknown>) => b.type === 'thinking');
    expect(thinking).toBeTruthy();
    expect(thinking.thinking).toContain('let me search the haystack');

    const tools = flat.filter((b: Record<string, unknown>) => b.kind === 'tool');
    expect(tools.map((t: { id: string }) => t.id).sort()).toEqual(
      [CALL_A, CALL_B, CALL_C, CALL_D].sort(),
    );

    const bash = tools.find((t: { name: string }) => t.name === 'Bash');
    expect(bash.result).toBeTruthy();
    expect(JSON.stringify(bash.result.content)).toContain('needle found at line 42');

    const edit = tools.find((t: { name: string }) => t.name === 'MultiEdit');
    expect(edit.input).toMatchObject({ file_path: '/tmp/piproj/hay.txt' });
    expect(edit.input.edits[0]).toEqual({ old_string: 'hay', new_string: 'needle' });
    expect(edit.result).toBeTruthy();

    const read = tools.find((t: { name: string }) => t.name === 'Read');
    const img = read.result.content.find((b: { type: string }) => b.type === 'image');
    expect(img).toBeTruthy();
    expect(img.source).toEqual({ type: 'base64', media_type: 'image/png', data: PNG_B64 });

    expect(JSON.stringify(detail.thread)).toContain('Found the needle.');
  });
});

describe('pi subagent embedding', () => {
  it('marks the parent session as having a sidechain and folds child tokens into it', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s2 = sessions.find((s: { id: string }) => s.id === 'pi-sess-2');
    expect(s2.hasSidechain).toBe(true);
    expect(s2.totalTokens).toBe(120);
    expect(s2.title).toBe('dispatch a scout to map the caves');
  });

  it('nests the child run at its spawning toolCall via the canonical Task block', async () => {
    const detail = (await get('/api/sessions/pi-sess-2')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const task = flat.find((b: { name?: string }) => b.name === 'Task');
    expect(task.id).toBe(CALL_S);
    expect(task.input).toMatchObject({ description: 'Map the cave system', subagent_type: 'scout' });
    expect(task.input.prompt).toBe(SCOUT_TASK);

    expect(detail.subagents).toHaveLength(2);
    const run = detail.subagents.find((r: { agentType: string }) => r.agentType === 'scout');
    expect(run).toMatchObject({ agentType: 'scout', description: 'Map the cave system' });
    expect(run.toolUseId).toBe(CALL_S);
    expect(JSON.stringify(run)).toContain('glowworm grotto');
    expect(JSON.stringify(detail.thread)).not.toContain('glowworm');
  });

  it('attaches an unmatched child run as a detached (unanchored) subagent', async () => {
    const detail = (await get('/api/sessions/pi-sess-2')).json();
    const detached = detail.subagents.find((r: { toolUseId?: string }) => !r.toolUseId);
    expect(detached).toMatchObject({ agentType: '', description: '' });
    expect(JSON.stringify(detached)).toContain('abandoned expedition notes');
  });

  it('keeps a management-mode subagent call passthrough (no Task, no run)', async () => {
    const detail = (await get('/api/sessions/pi-sess-2')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    const mgmt = flat.find((b: { id?: string }) => b.id === CALL_M);
    expect(mgmt.name).toBe('subagent');
    expect(detail.subagents.some((r: { toolUseId?: string }) => r.toolUseId === CALL_M)).toBe(false);
  });

  it('promotes children to the main thread when the parent contributes no events', async () => {
    const detail = (await get('/api/sessions/pi-empty-parent')).json();
    expect(JSON.stringify(detail.thread)).toContain('promoted child speaks for the parent');
    expect(detail.subagents).toEqual([]);
  });

  it('finds child-transcript text under the PARENT session via search', async () => {
    const { sessions: results } = (await get('/api/search?q=glowworm')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'pi-sess-2')).toBe(true);
    expect(results.every((r: { sessionId: string }) => r.sessionId !== 'pi-child-1')).toBe(true);

    const { sessions: crashed } = (await get('/api/search?q=expedition')).json();
    expect(crashed.some((r: { sessionId: string }) => r.sessionId === 'pi-sess-2')).toBe(true);
  });

  it('indexes an orphaned child (missing parent file) as its own session', async () => {
    const detail = (await get('/api/sessions/pi-orphan-1')).json();
    expect(JSON.stringify(detail.thread)).toContain('orphan child with no parent');
    expect(detail.subagents).toEqual([]);
  });
});

describe('pi provider-aware cost', () => {
  it('records both providers, prices only the cloud turn, and flags the local one', async () => {
    const s = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'pi-sess-3');
    expect([...s.providers].sort()).toEqual(['lmstudio', 'openai-codex']);
    expect(s.totalCostUsd).toBeCloseTo(0.0006, 6);
    expect(s.hasLocalProvider).toBe(true);
  });
});

describe('pi tool errors', () => {
  it('counts only the `isError` result, never the unflagged ones', async () => {
    const conn = await getConnection();
    const [row] = await queryRows(
      conn,
      `SELECT COALESCE(sum(tool_error_count), 0) AS errors,
              count(*) FILTER (WHERE tool_error_count IS NULL) AS unknowns,
              max(tool_error_text) AS text
         FROM events WHERE session_id = 'pi-sess-1'`,
    );
    expect(Number(row!.errors)).toBe(1);
    expect(Number(row!.unknowns)).toBe(0);
    expect(row!.text).toBe('sh: vitest: command not found');
  });
});

describe('pi compaction markers', () => {
  it('counts the compaction entry and stamps the turn after it with pi’s own sizes', async () => {
    const detail = (await get('/api/sessions/pi-compact-1')).json();
    expect(detail.meta.compactionCount).toBe(1);

    const stamped = detail.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    expect(JSON.stringify(stamped[0].blocks)).toContain('carry on from the summary');
    expect(stamped[0].compaction).toMatchObject({
      summary: 'squeezed the long haul into this',
      preTokens: 123456,
      postTokens: 9000,
    });
  });

  it('keeps the marker out of the events (no system turn, message count unchanged)', async () => {
    const detail = (await get('/api/sessions/pi-compact-1')).json();
    expect(detail.meta.messageCount).toBe(4);
    expect(detail.thread.map((t: { role: string }) => t.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(JSON.stringify(detail.thread)).not.toContain('a branch digest');
  });
});

interface NestedSpawn {
  call: string;
  task: string;
  runId?: string;
}

function writeNestedPiSession(file: string, id: string, prompt: string, spawns: NestedSpawn[] = []): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    jsonl([
      { type: 'session', version: 3, id, timestamp: ts5(0), cwd: '/tmp/piproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: ts5(1), message: { role: 'user', content: [{ type: 'text', text: prompt }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts5(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [
          { type: 'text', text: `spoken by ${id}` },
          ...spawns.map((s) => ({ type: 'toolCall', id: s.call, name: 'subagent', arguments: { agent: 'scout', task: s.task } })),
        ],
        usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
      } },
      ...spawns
        .filter((s) => s.runId)
        .map((s, i) => ({ type: 'message', id: `tr${i}`, parentId: 'a1', timestamp: ts5(9), message: { role: 'toolResult', toolCallId: s.call, toolName: 'subagent', content: [{ type: 'text', text: 'done' }], details: { mode: 'single', runId: s.runId, results: [{ agent: 'scout', task: s.task }] } } })),
    ]),
  );
}

type Run = { agentId: string; parentAgentId?: string; toolUseId?: string };
const linksOf = (runs: Run[]) =>
  Object.fromEntries(runs.map((r) => [r.agentId, { parent: r.parentAgentId, call: r.toolUseId }]));

describe('pi nested subagents', () => {
  const NEST = 'nest-root-file';
  const LEDGE = 'Survey the ledge';

  beforeAll(async () => {
    const dir = join(piDir, '--tmp-piproj--');
    const run = (parent: string, runId: string, index = 0) =>
      join(parent.replace(/\.jsonl$/, ''), runId, `run-${index}`, 'session.jsonl');

    const root = join(dir, `${NEST}.jsonl`);
    const east = run(root, 'runE');
    const west = run(root, 'runW');
    const eastLedge = run(east, 'runEL');
    writeNestedPiSession(root, 'pi-nest-root', 'explore both wings', [
      { call: 'call-east', task: 'Explore the east wing', runId: 'runE' },
      { call: 'call-west', task: 'Explore the west wing', runId: 'runW' },
      { call: 'call-root-ledge', task: LEDGE, runId: 'runRL' },
    ]);
    writeNestedPiSession(east, 'pi-nest-east', 'Explore the east wing', [{ call: 'call-east-ledge', task: LEDGE, runId: 'runEL' }]);
    writeNestedPiSession(west, 'pi-nest-west', 'Explore the west wing', [{ call: 'call-west-ledge', task: LEDGE, runId: 'runWL' }]);
    writeNestedPiSession(run(root, 'runRL'), 'pi-nest-root-ledge', LEDGE);
    writeNestedPiSession(run(west, 'runWL'), 'pi-nest-west-ledge', LEDGE);
    writeNestedPiSession(eastLedge, 'pi-nest-east-ledge', LEDGE, [{ call: 'call-drop', task: 'Measure the drop', runId: 'runD' }]);
    writeNestedPiSession(run(eastLedge, 'runD'), 'pi-nest-drop', 'Measure the drop');

    const crashRoot = join(dir, 'crash-root-file.jsonl');
    const crashRun = run(crashRoot, 'runC');
    writeNestedPiSession(crashRoot, 'pi-crash-root', 'descend the shaft', [{ call: 'call-lost', task: 'Descend first' }]);
    writeNestedPiSession(crashRun, 'pi-crash-run', 'Descend first', [{ call: 'call-rope', task: 'Check the rope', runId: 'runR' }]);
    writeNestedPiSession(run(crashRun, 'runR'), 'pi-crash-nested', 'Check the rope');

    const hollowRoot = join(dir, 'hollow-root-file.jsonl');
    const hollowRun = run(hollowRoot, 'runH');
    writeFileSync(hollowRoot, jsonl([{ type: 'session', version: 3, id: 'pi-hollow-root', timestamp: ts5(0), cwd: '/tmp/piproj' }]));
    writeNestedPiSession(hollowRun, 'pi-hollow-run', 'echo in the hollow', [{ call: 'call-echo', task: 'Trace the echo', runId: 'runT' }]);
    writeNestedPiSession(run(hollowRun, 'runT'), 'pi-hollow-nested', 'Trace the echo');

    const openRoot = join(dir, 'open-root-file.jsonl');
    const openMid = run(openRoot, 'runM');
    writeNestedPiSession(openRoot, 'pi-open-root', 'light the lanterns', [{ call: 'call-mid', task: 'Light them all', runId: 'runM' }]);
    writeNestedPiSession(openMid, 'pi-open-mid', 'Light them all', [{ call: 'call-pending', task: 'Light the last one' }]);
    writeNestedPiSession(run(openMid, 'runP'), 'pi-open-nested', 'Light the last one');

    const parRoot = join(dir, 'par-root-file.jsonl');
    const parMid = run(parRoot, 'runM');
    const tasks = [{ agent: 'scout', task: 'Sound the north well' }, { agent: 'digger', task: 'Sound the south well' }];
    writeNestedPiSession(parRoot, 'pi-par-root', 'sound the wells', [{ call: 'call-mid', task: 'Sound both wells', runId: 'runM' }]);
    writeNestedPiSession(parMid, 'pi-par-mid', 'Sound both wells');
    appendFileSync(
      parMid,
      jsonl([
        { type: 'message', id: 'a2', parentId: 'a1', timestamp: ts5(10), message: {
          role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
          content: [{ type: 'toolCall', id: 'call-par', name: 'subagent', arguments: { tasks } }],
        } },
        { type: 'message', id: 'tr9', parentId: 'a2', timestamp: ts5(20), message: { role: 'toolResult', toolCallId: 'call-par', toolName: 'subagent', content: [{ type: 'text', text: 'done' }], details: { mode: 'parallel', runId: 'runPar', results: tasks } } },
      ]),
    );
    writeNestedPiSession(run(parMid, 'runPar', 0), 'pi-par-north', 'Sound the north well');
    writeNestedPiSession(run(parMid, 'runPar', 1), 'pi-par-south', 'Sound the south well');

    const { reindex } = await import('../src/data/indexing/index.js');
    await reindex();
  });

  it('indexes runs at every depth under the root session, with their tokens and cost', async () => {
    const sessions = (await get('/api/sessions')).json();
    const ids = sessions.map((s: { id: string }) => s.id).filter((id: string) => /^pi-(nest|crash|hollow|open|par)-/.test(id));
    expect(ids.sort()).toEqual(['pi-crash-root', 'pi-hollow-root', 'pi-nest-root', 'pi-open-root', 'pi-par-root']);

    const root = sessions.find((s: { id: string }) => s.id === 'pi-nest-root');
    expect(root.totalTokens).toBe(7000);
    expect(root.totalCostUsd).toBeCloseTo(0.00525, 6);

    const rows = await queryRows(
      await getConnection(),
      `SELECT session_id, is_sidechain, count(DISTINCT file_path) AS files
         FROM events WHERE file_path LIKE '%${NEST}%' GROUP BY ALL ORDER BY is_sidechain`,
    );
    expect(rows.map((r) => ({ ...r, files: Number(r.files) }))).toEqual([
      { session_id: 'pi-nest-root', is_sidechain: false, files: 1 },
      { session_id: 'pi-nest-root', is_sidechain: true, files: 6 },
    ]);
  });

  it('links each run to the call in its own parent, even when descriptions repeat', async () => {
    const detail = (await get('/api/sessions/pi-nest-root')).json();
    expect(detail.subagents).toHaveLength(6);
    expect(linksOf(detail.subagents)).toEqual({
      'pi-nest-east': { parent: undefined, call: 'call-east' },
      'pi-nest-west': { parent: undefined, call: 'call-west' },
      'pi-nest-root-ledge': { parent: undefined, call: 'call-root-ledge' },
      'pi-nest-east-ledge': { parent: 'pi-nest-east', call: 'call-east-ledge' },
      'pi-nest-west-ledge': { parent: 'pi-nest-west', call: 'call-west-ledge' },
      'pi-nest-drop': { parent: 'pi-nest-east-ledge', call: 'call-drop' },
    });
  });

  it('links a nested run whose parent never got its own spawn result', async () => {
    const detail = (await get('/api/sessions/pi-crash-root')).json();
    expect(detail.meta.totalTokens).toBe(3000);
    expect(detail.subagents).toHaveLength(2);
    expect(linksOf(detail.subagents)).toEqual({
      'pi-crash-run': { parent: undefined, call: undefined },
      'pi-crash-nested': { parent: 'pi-crash-run', call: 'call-rope' },
    });
  });

  it('keeps the parent of a nested run whose spawning call is still open', async () => {
    const detail = (await get('/api/sessions/pi-open-root')).json();
    expect(detail.subagents).toHaveLength(2);
    expect(linksOf(detail.subagents)).toEqual({
      'pi-open-mid': { parent: undefined, call: 'call-mid' },
      'pi-open-nested': { parent: 'pi-open-mid', call: undefined },
    });
  });

  it('gives every nested run of a parallel call the parent that made the call', async () => {
    const detail = (await get('/api/sessions/pi-par-root')).json();
    expect(detail.subagents).toHaveLength(3);
    const byId = new Map<string, object>(detail.subagents.map((r: Run) => [r.agentId, r]));
    expect(byId.get('pi-par-mid')).not.toHaveProperty('parentAgentId');
    expect(byId.get('pi-par-north')).toMatchObject({ parentAgentId: 'pi-par-mid', agentType: 'scout', description: 'Sound the north well' });
    expect(byId.get('pi-par-south')).toMatchObject({ parentAgentId: 'pi-par-mid', agentType: 'digger', description: 'Sound the south well' });
  });

  it('keeps a nested run out of the main thread when its parent stands in for an empty root', async () => {
    const detail = (await get('/api/sessions/pi-hollow-root')).json();
    const main = JSON.stringify(detail.thread);
    expect(main).toContain('spoken by pi-hollow-run');
    expect(main).not.toContain('spoken by pi-hollow-nested');
    expect(linksOf(detail.subagents)).toEqual({
      'pi-hollow-nested': { parent: undefined, call: 'call-echo' },
    });
  });
});
