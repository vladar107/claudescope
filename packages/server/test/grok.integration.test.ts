import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-grok-'));
const grokDir = join(work, 'grok');

process.env.GROK_SESSIONS_DIR = grokDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const CWD_DIR = join(grokDir, '%2Ftmp%2Fgrokproj');
const BASE_MS = Date.parse('2026-06-20T10:00:00.000Z');
const iso = (s: number) => new Date(BASE_MS + s * 1000).toISOString();

const CALL_READ = 'call-aaaa-0';
const CALL_EDIT = 'call-aaaa-1';
const CALL_BASH = 'call-aaaa-2';
const CALL_SPAWN = 'call-bbbb-0';
interface McpCall {
  id: string;
  wrapper: string;
  args: Record<string, unknown>;
  ran?: [server: string, tool: string];
  shown: string;
  input?: unknown;
}
const QUERY_DOCS = 'context7__query-docs';
// `input` is given where the block does not show the arguments as authored.
const MCP_CALLS: McpCall[] = [
  { id: 'mcp-inline', wrapper: 'use_tool', args: { tool_name: QUERY_DOCS, tool_input: { query: 'needles' } }, shown: `mcp__${QUERY_DOCS}`, input: { query: 'needles' } },
  { id: 'mcp-args-file', wrapper: 'use_tool', args: { tool_name: QUERY_DOCS, tool_input_file: '/tmp/args.json' }, shown: `mcp__${QUERY_DOCS}`, input: { tool_input_file: '/tmp/args.json' } },
  { id: 'mcp-file', wrapper: 'use_tool', args: { file: '/tmp/call.json' }, ran: ['tracker', 'get_issue'], shown: 'mcp__tracker__get_issue' },
  { id: 'mcp-file-unrun', wrapper: 'use_tool', args: { file: '/tmp/unrun.json' }, shown: 'use_tool' },
  { id: 'mcp-other', wrapper: 'CallMcpTool', args: { anything: { a: 1 } }, ran: ['tracker', 'get_issue'], shown: 'mcp__tracker__get_issue' },
  { id: 'mcp-other-unrun', wrapper: 'CallMcpTool', args: { anything: { a: 1 } }, shown: 'CallMcpTool' },
];
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const update = (ms: number, sessionUpdate: Record<string, unknown>, meta?: Record<string, unknown>) => ({
  timestamp: Math.floor(ms / 1000),
  method: 'session/update',
  params: {
    sessionId: 'x',
    update: sessionUpdate,
    _meta: { eventId: `e-${ms}`, agentTimestampMs: ms, ...meta },
  },
});

function writeSummary(dir: string, id: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(dir, 'summary.json'),
    JSON.stringify({
      info: { id, cwd: '/tmp/grokproj' },
      created_at: iso(0),
      updated_at: iso(120),
      current_model_id: 'grok-4.5',
      ...extra,
    }),
  );
}

function writeMainSession(): void {
  const dir = join(CWD_DIR, 'grok-sess-1');
  mkdirSync(dir, { recursive: true });
  writeSummary(dir, 'grok-sess-1', { generated_title: 'Needle hunt in the grok haystack' });
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'system', content: 'You are Grok. secret-system-marker' },
      { type: 'user', content: [{ type: 'text', text: '<user_info>\nOS: macos injected-info-marker\n</user_info>' }] },
      { type: 'user', content: [{ type: 'text', text: 'project instructions injected-agents-marker' }], synthetic_reason: 'agents_md' },
      {
        type: 'user',
        prompt_index: 0,
        content: [
          {
            type: 'text',
            text: '<image_files>\nThe following images were provided by the user and saved to the workspace for future use:\n1. /tmp/grokproj/assets/image-1.png scaffold-marker\n</image_files>\n\n<user_query>\nfind the needle in the grok haystack [Image #1] \n</user_query>',
          },
          { type: 'image', url: `data:image/png;base64,${PNG_B64}` },
          { type: 'image', url: 'https://example.com/not-inline.png' },
        ],
      },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'let me grep the grok haystack' }],
        encrypted_content: 'OPAQUE',
        status: 'completed',
      },
      {
        type: 'assistant',
        content: 'Searching now.',
        model_id: 'grok-4.5',
        tool_calls: [
          { id: CALL_READ, name: 'read_file', arguments: JSON.stringify({ target_file: '/tmp/grokproj/hay.txt' }) },
          { id: CALL_EDIT, name: 'search_replace', arguments: JSON.stringify({ file_path: '/tmp/grokproj/hay.txt', old_string: 'hay', new_string: 'needle' }) },
          { id: CALL_BASH, name: 'run_terminal_command', arguments: JSON.stringify({ command: 'grep needle hay.txt', description: 'Search the haystack' }) },
          ...MCP_CALLS.map((c) => ({ id: c.id, name: c.wrapper, arguments: JSON.stringify(c.args) })),
        ],
      },
      { type: 'tool_result', tool_call_id: CALL_READ, content: '1→hay in the stack' },
      { type: 'tool_result', tool_call_id: CALL_EDIT, content: 'The file hay.txt has been edited' },
      { type: 'tool_result', tool_call_id: CALL_BASH, content: 'needle found at line 42' },
      ...MCP_CALLS.map((c) => ({ type: 'tool_result', tool_call_id: c.id, content: 'docs about needles' })),
      { type: 'assistant', content: 'Found the needle.', model_id: 'grok-4.5' },
    ]),
  );
  writeFileSync(
    join(dir, 'updates.jsonl'),
    jsonl([
      update(BASE_MS + 1000, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'find the needle' }, _meta: { promptIndex: 0 } }),
      update(BASE_MS + 5000, { sessionUpdate: 'tool_call', toolCallId: CALL_READ, title: 'read_file' }),
      update(BASE_MS + 6000, { sessionUpdate: 'tool_call', toolCallId: CALL_EDIT, title: 'search_replace' }),
      ...MCP_CALLS.map((c) => update(BASE_MS + 7000, {
        sessionUpdate: 'tool_call_update',
        toolCallId: c.id,
        ...(c.ran
          ? { status: 'completed', rawOutput: { type: 'MCP', server_name: c.ran[0], tool_name: c.ran[1], output: { OkayOutput: 'ok' } } }
          : { status: 'in_progress' }),
      })),
      update(BASE_MS + 30000, {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p-1',
        stop_reason: 'end_turn',
        usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, cachedReadTokens: 200, reasoningTokens: 40, modelCalls: 2 },
      }),
    ]),
  );
}

function writeSubagentPair(): void {
  const parentDir = join(CWD_DIR, 'grok-sess-2');
  mkdirSync(parentDir, { recursive: true });
  writeSummary(parentDir, 'grok-sess-2', { generated_title: 'Dispatch a cave reviewer' });
  writeFileSync(
    join(parentDir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\ndispatch a reviewer to the caves\n</user_query>' }] },
      {
        type: 'assistant',
        content: 'Spawning a reviewer.',
        model_id: 'grok-4.5',
        tool_calls: [
          { id: CALL_SPAWN, name: 'spawn_subagent', arguments: JSON.stringify({ description: 'Review the cave code', prompt: 'Review the caves\nthoroughly.' }) },
        ],
      },
      { type: 'tool_result', tool_call_id: CALL_SPAWN, content: 'subagent_id: grok-child-1\nstatus: started' },
      { type: 'assistant', content: 'The reviewer finished.', model_id: 'grok-4.5' },
    ]),
  );
  writeFileSync(
    join(parentDir, 'updates.jsonl'),
    jsonl([
      update(BASE_MS + 1000, {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p-1',
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedReadTokens: 0 },
      }),
    ]),
  );
  const metaDir = join(parentDir, 'subagents', 'grok-child-1');
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(
    join(metaDir, 'meta.json'),
    JSON.stringify({
      subagent_id: 'grok-child-1',
      parent_session_id: 'grok-sess-2',
      child_session_id: 'grok-child-1',
      subagent_type: 'general-purpose',
      description: 'Review the cave code',
      prompt: 'Review the caves\nthoroughly.',
      status: 'completed',
    }),
  );

  const childDir = join(CWD_DIR, 'grok-child-1');
  mkdirSync(childDir, { recursive: true });
  writeSummary(childDir, 'grok-child-1', {
    session_kind: 'subagent',
    agent_name: 'general-purpose',
    generated_title: 'Review the caves thoroughly',
  });
  writeFileSync(
    join(childDir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nReview the caves\nthoroughly.\n</user_query>' }] },
      { type: 'assistant', content: 'Cave review done: the glowworm grotto is sound.', model_id: 'grok-4.5' },
    ]),
  );
  writeFileSync(
    join(childDir, 'updates.jsonl'),
    jsonl([
      update(BASE_MS + 2000, {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p-c1',
        usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70, cachedReadTokens: 0 },
      }),
    ]),
  );
}

function writeDegradedSession(): void {
  const dir = join(CWD_DIR, 'grok-sess-3');
  mkdirSync(dir, { recursive: true });
  writeSummary(dir, 'grok-sess-3');
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nchart the abyssal trench\n</user_query>' }] },
      { type: 'assistant', content: 'Trench charted.', model_id: 'grok-4.5' },
    ]) + '{"type":"assis',
  );
}

function writeOrphanChild(): void {
  const dir = join(CWD_DIR, 'grok-orphan-1');
  mkdirSync(dir, { recursive: true });
  writeSummary(dir, 'grok-orphan-1', { session_kind: 'subagent' });
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: 'orphan child with no parent' }] },
      { type: 'assistant', content: 'Standing alone.', model_id: 'grok-4.5' },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  mkdirSync(grokDir, { recursive: true });
  writeFileSync(join(grokDir, 'session_search.sqlite'), 'not jsonl');
  writeMainSession();
  writeSubagentPair();
  writeDegradedSession();
  writeOrphanChild();
  writeFileSync(join(CWD_DIR, 'prompt_history.jsonl'), jsonl([{ prompt: 'not a session' }]));

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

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

describe('grok session indexing', () => {
  it('lists the grok sessions (child folds into parent; orphan stays standalone)', async () => {
    const sessions = (await get('/api/sessions')).json();
    expect(sessions.map((s: { id: string }) => s.id).sort()).toEqual([
      'grok-orphan-1',
      'grok-sess-1',
      'grok-sess-2',
      'grok-sess-3',
    ]);
    const s1 = sessions.find((s: { id: string }) => s.id === 'grok-sess-1');
    expect(s1.connectorId).toBe('grok');
    expect(s1.models).toContain('grok-4.5');
    expect(s1.title).toBe('Needle hunt in the grok haystack');
  });

  it('falls back to the stripped first user message when summary has no title', async () => {
    const s3 = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'grok-sess-3');
    expect(s3.title).toBe('chart the abyssal trench');
  });

  it('splits cachedReadTokens out of inputTokens and prices at the grok-4.5 rate', async () => {
    const s1 = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'grok-sess-1');
    expect(s1.totalTokens).toBe(1500);
    expect(s1.totalCostUsd).toBeCloseTo(0.0039, 6);
  });

  it('indexes a session with NO updates.jsonl (zero usage, summary timestamps)', async () => {
    const s3 = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'grok-sess-3');
    expect(s3.totalTokens).toBe(0);
    expect(s3.totalCostUsd).toBe(0);
  });

  it('keeps injected context rows out of the index and search', async () => {
    for (const marker of ['injected-info-marker', 'injected-agents-marker', 'secret-system-marker']) {
      const { sessions: hits } = (await get(`/api/search?q=${marker}`)).json();
      expect(hits).toEqual([]);
    }
    const { sessions: hits } = (await get('/api/search?q=haystack')).json();
    expect(hits.some((r: { sessionId: string }) => r.sessionId === 'grok-sess-1')).toBe(true);
  });

  it('exposes the grok source dir and groups analytics by agent', async () => {
    const sources = (await get('/api/sources')).json();
    expect(sources.some((s: { id: string }) => s.id === 'grok')).toBe(true);
    const { rows } = (await get('/api/analytics?groupBy=agent')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('grok');
  });
});

describe('grok session detail', () => {
  it('reports no context size: turn_completed usage is a per-turn total, not one prompt', async () => {
    const detail = (await get('/api/sessions/grok-sess-1')).json();
    expect(detail.meta.totalTokens).toBeGreaterThan(0);
    expect('contextTokens' in detail.meta).toBe(false);
    expect('compactionCount' in detail.meta).toBe(false);
  });

  it('renders plaintext reasoning, strips the user_query wrapper, embeds the image, maps tools', async () => {
    const detail = (await get('/api/sessions/grok-sess-1')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    const all = JSON.stringify(detail.thread);

    expect(all).not.toContain('injected-info-marker');
    expect(all).not.toContain('injected-agents-marker');
    expect(all).not.toContain('<user_query>');
    expect(all).not.toContain('image_files');
    expect(all).not.toContain('scaffold-marker');
    expect(all).toContain('find the needle in the grok haystack [Image #1]');

    const thinking = flat.find((b: Record<string, unknown>) => b.type === 'thinking');
    expect(thinking.thinking).toContain('let me grep the grok haystack');

    const attachments = flat.filter((b: Record<string, unknown>) => b.kind === 'attachment');
    expect(attachments).toHaveLength(1);
    expect(attachments[0].attachment).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    });

    const tools = flat.filter((b: Record<string, unknown>) => b.kind === 'tool');
    const read = tools.find((t: { name: string }) => t.name === 'Read');
    expect(read.input).toMatchObject({ file_path: '/tmp/grokproj/hay.txt' });
    expect(JSON.stringify(read.result.content)).toContain('hay in the stack');
    const edit = tools.find((t: { name: string }) => t.name === 'Edit');
    expect(edit.input).toMatchObject({
      file_path: '/tmp/grokproj/hay.txt',
      old_string: 'hay',
      new_string: 'needle',
    });
    expect(edit.result).toBeTruthy();
    const bash = tools.find((t: { name: string }) => t.name === 'Bash');
    expect(bash.input).toMatchObject({ command: 'grep needle hay.txt' });
    expect(JSON.stringify(bash.result.content)).toContain('needle found at line 42');
    for (const c of MCP_CALLS) {
      const { name, input } = tools.find((t: { id: string }) => t.id === c.id);
      expect([name, input], c.id).toEqual([c.shown, c.input ?? c.args]);
    }

    expect(all).toContain('Found the needle.');
  });

  it.each([['a string', '{"query": needles}'], ['an array', ['needles']]])(
    'attributes a use_tool call whose tool_input is %s and keeps the value visible',
    async (_type, value) => {
      const dir = join(work, 'mistyped');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'chat_history.jsonl');
      writeFileSync(file, jsonl([
        { type: 'assistant', content: '', model_id: 'grok-4.5', tool_calls: [
          { id: 'c1', name: 'use_tool', arguments: JSON.stringify({ tool_name: QUERY_DOCS, tool_input: value }) },
        ] },
      ]));
      const { parseGrokSession } = await import('../src/connectors/grok/normalize.js');
      const [block] = parseGrokSession(file)!.events[0]!.message.content as { name: string; input: Record<string, unknown> }[];
      expect(block!.name).toBe(`mcp__${QUERY_DOCS}`);
      expect(Object.values(block!.input)).toContainEqual(value);
    },
  );

  it('tolerates a corrupt trailing chat line', async () => {
    const detail = (await get('/api/sessions/grok-sess-3')).json();
    expect(JSON.stringify(detail.thread)).toContain('Trench charted.');
  });
});

describe('grok subagent embedding', () => {
  it('folds the sibling child into the parent (sidechain + tokens)', async () => {
    const s2 = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'grok-sess-2');
    expect(s2.hasSidechain).toBe(true);
    expect(s2.totalTokens).toBe(180);
    expect(s2.title).toBe('Dispatch a cave reviewer');
  });

  it('nests the child at its spawn_subagent call via the canonical Task block', async () => {
    const detail = (await get('/api/sessions/grok-sess-2')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const task = flat.find((b: { name?: string }) => b.name === 'Task');
    expect(task.id).toBe(CALL_SPAWN);
    expect(task.input).toMatchObject({
      description: 'Review the cave code',
      subagent_type: 'general-purpose',
      prompt: 'Review the caves\nthoroughly.',
    });

    expect(detail.subagents).toHaveLength(1);
    const run = detail.subagents[0];
    expect(run).toMatchObject({ agentType: 'general-purpose', description: 'Review the cave code' });
    expect(run.toolUseId).toBe(CALL_SPAWN);
    expect(JSON.stringify(run)).toContain('glowworm grotto');
    expect(JSON.stringify(detail.thread)).not.toContain('glowworm');
  });

  it('finds child-transcript text under the PARENT session via search', async () => {
    const { sessions: results } = (await get('/api/search?q=glowworm')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'grok-sess-2')).toBe(true);
    expect(results.every((r: { sessionId: string }) => r.sessionId !== 'grok-child-1')).toBe(true);
  });

  it('indexes an orphaned child (no parent claims it) as its own session', async () => {
    const detail = (await get('/api/sessions/grok-orphan-1')).json();
    expect(JSON.stringify(detail.thread)).toContain('orphan child with no parent');
    expect(detail.subagents).toEqual([]);
  });
});

interface NestedSpawn {
  call: string;
  description: string;
  childId: string;
  unreadableMeta?: boolean;
}

const NEST_DIR = join(grokDir, '%2Ftmp%2Fgroknest');

function writeNestedGrokSession(id: string, spawns: NestedSpawn[] = []): void {
  const dir = join(NEST_DIR, id);
  mkdirSync(dir, { recursive: true });
  writeSummary(dir, id);
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: `<user_query>\nprompt for ${id}\n</user_query>` }] },
      {
        type: 'assistant',
        content: `spoken by ${id}`,
        model_id: 'grok-4.5',
        tool_calls: spawns.map((s) => ({ id: s.call, name: 'spawn_subagent', arguments: JSON.stringify({ description: s.description, prompt: `prompt for ${s.childId}` }) })),
      },
      ...spawns.map((s) => ({ type: 'tool_result', tool_call_id: s.call, content: 'status: started' })),
    ]),
  );
  writeFileSync(
    join(dir, 'updates.jsonl'),
    jsonl([
      update(BASE_MS + 1000, {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p-1',
        usage: { inputTokens: 1000, outputTokens: 0, totalTokens: 1000, cachedReadTokens: 0 },
      }),
    ]),
  );
  for (const s of spawns) {
    const metaDir = join(dir, 'subagents', s.childId);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, 'meta.json'),
      s.unreadableMeta
        ? '{"subagent_id": "gro'
        : JSON.stringify({ child_session_id: s.childId, parent_session_id: id, subagent_type: 'general-purpose', description: s.description }),
    );
  }
}

type Run = { agentId: string; parentAgentId?: string; toolUseId?: string };
const linksOf = (runs: Run[]) =>
  Object.fromEntries(runs.map((r) => [r.agentId, { parent: r.parentAgentId, call: r.toolUseId }]));

describe('grok nested subagents', () => {
  const LEDGE = 'Survey the ledge';

  beforeAll(async () => {
    writeNestedGrokSession('nest-root', [
      { call: 'call-east', description: 'Explore the east wing', childId: 'nest-east' },
      { call: 'call-west', description: 'Explore the west wing', childId: 'nest-west' },
      { call: 'call-root-ledge', description: LEDGE, childId: 'nest-root-ledge' },
    ]);
    writeNestedGrokSession('nest-east', [{ call: 'call-east-ledge', description: LEDGE, childId: 'nest-east-ledge' }]);
    writeNestedGrokSession('nest-west', [{ call: 'call-west-ledge', description: LEDGE, childId: 'nest-west-ledge' }]);
    writeNestedGrokSession('nest-root-ledge');
    writeNestedGrokSession('nest-west-ledge');
    writeNestedGrokSession('nest-east-ledge', [{ call: 'call-drop', description: 'Measure the drop', childId: 'nest-drop' }]);
    writeNestedGrokSession('nest-drop');

    writeNestedGrokSession('crash-root', [{ call: 'call-lost', description: 'Descend first', childId: 'crash-run', unreadableMeta: true }]);
    writeNestedGrokSession('crash-run', [
      { call: 'call-rope', description: 'Check the rope', childId: 'crash-nested' },
      { call: 'call-lost-too', description: 'Check the anchor', childId: 'crash-nested-lost', unreadableMeta: true },
    ]);
    writeNestedGrokSession('crash-nested-lost');
    writeNestedGrokSession('crash-nested');

    writeNestedGrokSession('cycle-a', [{ call: 'call-ab', description: 'Go to b', childId: 'cycle-b' }]);
    writeNestedGrokSession('cycle-b', [{ call: 'call-ba', description: 'Go to a', childId: 'cycle-a' }]);

    const { reindex } = await import('../src/data/indexing/index.js');
    await reindex();
  });

  it('indexes runs at every depth under the root session, with their tokens and cost', async () => {
    const sessions = (await get('/api/sessions')).json();
    const ids = sessions.map((s: { id: string }) => s.id).filter((id: string) => /^(nest|crash)-/.test(id));
    expect(ids.sort()).toEqual(['crash-root', 'nest-root']);

    const root = sessions.find((s: { id: string }) => s.id === 'nest-root');
    expect(root.totalTokens).toBe(7000);
    expect(root.totalCostUsd).toBeCloseTo(0.014, 6);

    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const rows = await queryRows(
      await getConnection(),
      `SELECT session_id, is_sidechain, count(DISTINCT file_path) AS files
         FROM events WHERE regexp_matches(file_path, '[/\\\\]nest-') GROUP BY ALL ORDER BY is_sidechain`,
    );
    expect(rows.map((r) => ({ ...r, files: Number(r.files) }))).toEqual([
      { session_id: 'nest-root', is_sidechain: false, files: 1 },
      { session_id: 'nest-root', is_sidechain: true, files: 6 },
    ]);
  });

  it('links each run to the call in its own parent, even when descriptions repeat', async () => {
    const detail = (await get('/api/sessions/nest-root')).json();
    expect(detail.subagents).toHaveLength(6);
    expect(linksOf(detail.subagents)).toEqual({
      'nest-east': { parent: undefined, call: 'call-east' },
      'nest-west': { parent: undefined, call: 'call-west' },
      'nest-root-ledge': { parent: undefined, call: 'call-root-ledge' },
      'nest-east-ledge': { parent: 'nest-east', call: 'call-east-ledge' },
      'nest-west-ledge': { parent: 'nest-west', call: 'call-west-ledge' },
      'nest-drop': { parent: 'nest-east-ledge', call: 'call-drop' },
    });
  });

  it('keeps nested runs under their parent when a meta.json on the way is unreadable', async () => {
    const detail = (await get('/api/sessions/crash-root')).json();
    expect(detail.meta.totalTokens).toBe(4000);
    expect(detail.subagents).toHaveLength(3);
    expect(linksOf(detail.subagents)).toEqual({
      'crash-run': { parent: undefined, call: undefined },
      'crash-nested': { parent: 'crash-run', call: 'call-rope' },
      'crash-nested-lost': { parent: 'crash-run', call: undefined },
    });
  });

  it('keeps every member of a link cycle a standalone session', async () => {
    const sessions = (await get('/api/sessions')).json();
    for (const id of ['cycle-a', 'cycle-b']) {
      const listed = sessions.find((s: { id: string }) => s.id === id);
      expect(listed).toMatchObject({ totalTokens: 1000, hasSidechain: false });
      const detail = (await get(`/api/sessions/${id}`)).json();
      expect(JSON.stringify(detail.thread)).toContain(`spoken by ${id}`);
    }
  });

  it('does not embed one cycle member as a run of the other', async () => {
    for (const id of ['cycle-a', 'cycle-b']) {
      const detail = (await get(`/api/sessions/${id}`)).json();
      expect(detail.subagents.map((r: Run) => r.agentId)).toEqual([]);
    }
  });
});
