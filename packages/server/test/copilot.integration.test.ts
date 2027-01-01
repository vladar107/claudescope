import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-copilot-'));
const copilotHome = join(work, 'copilot');
const sessionsDir = join(copilotHome, 'session-state');

process.env.COPILOT_SESSIONS_DIR = sessionsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const ts = (s: number) => new Date(Date.UTC(2026, 5, 16, 10, 0, s)).toISOString();
let evtId = 0;
const ev = (type: string, data: unknown) => ({ type, data, id: `e${evtId++}`, timestamp: ts(evtId), parentId: null });
const sub = (e: Record<string, unknown>, agentId: string) => ({ ...e, agentId });

const SECRET_B64 = Buffer.from('copilot-secret-bytes').toString('base64');

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function writeSession(
  uuid: string,
  workspaceName: string,
  events: unknown[],
  files: Record<string, Buffer> = {},
): void {
  const dir = join(sessionsDir, uuid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.jsonl'), jsonl(events));
  writeFileSync(
    join(dir, 'workspace.yaml'),
    `id: ${uuid}\ncwd: /tmp/cproj\ngit_root: /tmp/cproj\nrepository: me/cproj\nbranch: main\nname: ${workspaceName}\nuser_named: false\n`,
  );
  const fileNames = Object.keys(files);
  if (fileNames.length > 0) {
    mkdirSync(join(dir, 'files'), { recursive: true });
    for (const name of fileNames) writeFileSync(join(dir, 'files', name), files[name]!);
  }
}

function writeSession1(): void {
  writeSession(
    'sa',
    'Fix the bug',
    [
      ev('session.start', {
        sessionId: 'copilot-sess-1',
        copilotVersion: '1.0.62',
        context: { cwd: '/tmp/cproj', gitRoot: '/tmp/cproj', branch: 'main', repository: 'me/cproj', hostType: 'github' },
      }),
      ev('session.model_change', { newModel: 'gpt-5-mini', reasoningEffort: 'medium' }),
      ev('user.message', {
        content: 'fix the bug and here is a shot [📷 shot.png]',
        transformedContent: '<current_datetime>…</current_datetime>\n\nfix the bug…',
        attachments: [{ type: 'file', path: '/var/folders/T/shot.png', displayName: 'shot.png' }],
      }),
      ev('assistant.message', {
        messageId: 'm1',
        model: 'gpt-5-mini',
        content: "I'll fix it.",
        reasoningOpaque: 'ENCRYPTED_REASONING_BLOB',
        toolRequests: [
          { toolCallId: 'call-edit', name: 'edit', arguments: { path: '/tmp/cproj/app.ts', old_str: 'bug', new_str: 'fixed' } },
        ],
      }),
      ev('tool.execution_start', { toolCallId: 'call-edit', toolName: 'edit', arguments: { path: '/tmp/cproj/app.ts', old_str: 'bug', new_str: 'fixed' }, model: 'gpt-5-mini' }),
      ev('tool.execution_complete', { toolCallId: 'call-edit', success: true, result: { content: 'File app.ts updated with changes.' } }),
      ev('session.context_changed', { reason: 'model_change' }),
      ev('session.context_changed', { reason: 'compaction' }),
      ev('user.message', { content: 'carry on from the summary' }),
      ev('assistant.message', { messageId: 'm1b', model: 'gpt-5-mini', content: 'resumed with room to spare' }),
      ev('session.shutdown', {
        tokenDetails: { input: { tokenCount: 100 }, cache_read: { tokenCount: 20 }, output: { tokenCount: 50 } },
        codeChanges: { linesAdded: 1, linesRemoved: 1, filesModified: ['/tmp/cproj/app.ts'] },
        modelMetrics: { 'gpt-5-mini': { requests: { count: 1, cost: 0 }, usage: { inputTokens: 120, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 30 } } },
      }),
    ],
    { 'shot.png': Buffer.from(PNG_B64, 'base64') },
  );
}

function writeSession2(): void {
  writeSession('sb', 'Audit the project', [
    ev('session.start', {
      sessionId: 'copilot-sess-2',
      context: { cwd: '/tmp/cproj', branch: 'main', repository: 'me/cproj', hostType: 'github' },
    }),
    ev('session.model_change', { newModel: 'gpt-5-mini' }),
    ev('user.message', {
      content: 'audit the code and see this needle [📷 missing.png]',
      attachments: [{ type: 'file', path: '/var/folders/T/missing.png', displayName: 'missing.png' }],
    }),
    ev('assistant.message', {
      messageId: 'm2',
      model: 'gpt-5-mini',
      content: 'I will edit CLAUDE.md',
      toolRequests: [
        { toolCallId: 'call-deny', name: 'edit', arguments: { path: '/tmp/cproj/CLAUDE.md', old_str: 'x', new_str: 'y' } },
      ],
    }),
    ev('permission.requested', {
      requestId: 'r1',
      permissionRequest: { kind: 'write', toolCallId: 'call-deny', intention: 'Edit file', fileName: '/tmp/cproj/CLAUDE.md', diff: '@@ -1 +1 @@\n-x\n+y' },
    }),
    ev('permission.completed', { requestId: 'r1', toolCallId: 'call-deny', result: { kind: 'denied-interactively-by-user' } }),
    ev('assistant.message', { messageId: 'm3', model: 'gpt-5-mini', content: '', toolRequests: [{ toolCallId: 'call-rule', name: 'bash', arguments: { command: 'git push' } }] }),
    ev('permission.requested', { requestId: 'r2', permissionRequest: { kind: 'shell', toolCallId: 'call-rule', fullCommandText: 'git push' } }),
    ev('permission.completed', { requestId: 'r2', result: { kind: 'denied-by-rules', rules: [] } }),
    ev('tool.execution_complete', { toolCallId: 'call-rule', success: false, error: { message: 'Permission denied' } }),
    ev('assistant.message', { messageId: 'm4', model: 'gpt-5-mini', content: '', toolRequests: [{ toolCallId: 'call-judge', name: 'bash', arguments: { command: 'rm -rf dist' } }] }),
    ev('permission.completed', { requestId: 'r3', toolCallId: 'call-judge', decisionSource: 'assisted_approval', result: { kind: 'denied-interactively-by-user' } }),
    ev('assistant.message', { messageId: 'm5', model: 'gpt-5-mini', content: '', toolRequests: [{ toolCallId: 'call-ssh', name: 'bash', arguments: { command: 'git fetch' } }] }),
    ev('tool.execution_complete', { toolCallId: 'call-ssh', success: false, result: { content: 'Permission denied (publickey).' } }),
    ev('abort', { reason: 'user_initiated' }),
  ]);
}

function writeSession3(): void {
  writeSession('sc', 'Explore with subagent', [
    ev('session.start', {
      sessionId: 'copilot-sess-3',
      context: { cwd: '/tmp/cproj', branch: 'main', repository: 'me/cproj', hostType: 'github' },
    }),
    ev('session.model_change', { newModel: 'gpt-5-mini' }),
    ev('user.message', {
      content: 'inspect the entry point [📷 evil.png]',
      attachments: [{ type: 'file', path: '/var/folders/T/evil.png', displayName: 'evil.png' }],
    }),
    ev('assistant.message', {
      messageId: 'm3',
      model: 'gpt-5-mini',
      content: 'Delegating to the explore agent.',
      toolRequests: [
        { toolCallId: 'call-task', name: 'task', arguments: { description: 'Inspect entry point', prompt: 'Find the entry point of this repo.' } },
      ],
    }),
    sub(ev('subagent.started', { toolCallId: 'call-task', agentName: 'explore', agentDisplayName: 'Explore Agent', model: 'gpt-5-mini' }), 'call-task'),
    sub(ev('assistant.message', {
      model: 'gpt-5-mini',
      content: 'Scanning for the zebrafinder entry.',
      toolRequests: [{ toolCallId: 'call-sub-view', name: 'view', arguments: { path: '/tmp/cproj/package.json' } }],
    }), 'call-task'),
    sub(ev('tool.execution_start', { toolCallId: 'call-sub-view', toolName: 'view' }), 'call-task'),
    sub(ev('tool.execution_complete', { toolCallId: 'call-sub-view', success: true, result: { content: '{"main":"src/index.ts"}' } }), 'call-task'),
    sub(ev('session.context_changed', { reason: 'compaction' }), 'call-task'),
    sub(ev('assistant.message', { model: 'gpt-5-mini', content: 'resumed the zebrafinder scan' }), 'call-task'),
    sub(ev('assistant.message', {
      model: 'gpt-5-mini',
      content: 'Delegating the manifest read.',
      toolRequests: [
        { toolCallId: 'call-inner', name: 'task', arguments: { description: 'Read the manifest', prompt: 'Read package.json and report.' } },
      ],
    }), 'call-task'),
    sub(ev('subagent.started', { toolCallId: 'call-inner', agentName: 'read', agentDisplayName: 'Read Agent', model: 'gpt-5-mini' }), 'call-task'),
    sub(ev('assistant.message', { model: 'gpt-5-mini', content: 'the narwhalmanifest names src/index.ts' }), 'call-inner'),
    sub(ev('subagent.completed', { toolCallId: 'call-inner', agentName: 'read' }), 'call-task'),
    sub(ev('tool.execution_complete', { toolCallId: 'call-inner', success: true, result: { content: 'The manifest names src/index.ts.' } }), 'call-task'),
    sub(ev('subagent.completed', { toolCallId: 'call-task', agentName: 'explore' }), 'call-task'),
    ev('tool.execution_complete', { toolCallId: 'call-task', success: true, result: { content: 'Entry point is src/index.ts.' } }),
    sub(ev('assistant.message', { model: 'gpt-5-mini', content: 'ghost turn from a lost agent' }), 'call-ghost'),
    ev('assistant.message', { messageId: 'm4', model: 'gpt-5-mini', content: 'The entry point is src/index.ts.' }),
  ]);
  const secret = join(work, 'secret-outside.png');
  writeFileSync(secret, Buffer.from(SECRET_B64, 'base64'));
  mkdirSync(join(sessionsDir, 'sc', 'files'), { recursive: true });
  symlinkSync(secret, join(sessionsDir, 'sc', 'files', 'evil.png'));
}

interface CommandCase {
  name: string;
  tool?: string;
  denied?: true;
  content: string;
  data?: Record<string, unknown>;
  isError: boolean;
}
const telemetry = (exit_code: number) => ({ toolTelemetry: { metrics: { exit_code } } });
const failed = (error?: unknown) => ({ success: false, result: undefined, error });
const SANDBOX_NOTE = '\n\nThis command ran in a sandbox.';
const COMMAND_CASES: CommandCase[] = [
  { name: 'recorded exit 3', content: 'before\n<shellId: 1 completed with exit code 3>', data: { shellExecution: { exitCode: 3 }, ...telemetry(3) }, isError: true },
  { name: 'recorded exit 0', content: 'ok\n<shellId: 0 completed with exit code 0>', data: { shellExecution: { exitCode: 0 }, toolTelemetry: { metrics: {} } }, isError: false },
  { name: 'recorded exit 0, whatever the text ends with', content: '<exited with exit code 1>', data: { shellExecution: { exitCode: 0 } }, isError: false },
  { name: 'exit 3 in the telemetry, a note last', content: `before\n<shellId: 2 completed with exit code 3>${SANDBOX_NOTE}`, data: telemetry(3), isError: true },
  { name: 'exit 0 without a field, a printed line first and a note last', content: `<exited with exit code 1>\n<shellId: 3 completed with exit code 0>${SANDBOX_NOTE}`, isError: false },
  { name: 'exit 3 in the text only', content: 'before\nexit\n<exited with exit code 3>', isError: true },
  { name: 'exit 0 in the text only', content: 'ok\n<exited with exit code 0>', isError: false },
  { name: 'no output but the exit line', content: '<exited with exit code 1>', isError: true },
  { name: 'exit 1 after a printed exit 0', content: '<shellId: 9 completed with exit code 0>\n<exited with exit code 1>', isError: true },
  { name: 'exit 0 after a printed exit 1', content: '<shellId: 9 completed with exit code 1>\n<exited with exit code 0>', isError: false },
  { name: 'started in background', content: '<command started in background with shellId: bg>', isError: false },
  { name: 'background command read later', tool: 'read_bash', content: 'bg\nexit\n<command with id: bg exited with exit code 6>', isError: true },
  { name: 'background command read later, exit 0', tool: 'read_bash', content: 'bg\n<command with id: bg exited with exit code 0>', isError: false },
  { name: 'command ended by input', tool: 'write_bash', content: 'bye\n<command with id: repl exited with exit code 2>', isError: true },
  { name: 'negative code of PowerShell', tool: 'powershell', content: 'stopped\n<exited with exit code -1>', isError: true },
  { name: 'file that ends with an exit line', tool: 'view', content: 'log\n<exited with exit code 1>', isError: false },
  { name: 'failed call with a recorded exit 0', content: 'the shell was lost', data: { success: false, shellExecution: { exitCode: 0 } }, isError: true },
  { name: 'denied, then ran with exit 3', denied: true, content: 'ran\n<shellId: 5 completed with exit code 3>', data: { shellExecution: { exitCode: 3 }, ...telemetry(3) }, isError: true },
  { name: 'denied, then ran with exit 0', denied: true, content: 'ran\n<shellId: 6 completed with exit code 0>', data: { shellExecution: { exitCode: 0 } }, isError: false },
  { name: 'failed without a result, a bad shell id', tool: 'read_bash', content: 'Invalid shell ID: slow.', data: failed({ message: 'Invalid shell ID: slow.' }), isError: true },
  { name: 'failed without a result, a refused command', content: "Command not executed. The 'kill' command must specify at least one numeric PID.", data: failed({ message: "Command not executed. The 'kill' command must specify at least one numeric PID." }), isError: true },
  { name: 'failed with a result and an error', content: 'the result text', data: { success: false, error: { message: 'the error text' } }, isError: true },
  { name: 'denied, then failed with an error', denied: true, content: 'Permission denied by the user.', data: failed({ message: 'The user rejected this tool call.' }), isError: true },
  { name: 'failed without a result or an error', content: '', data: failed(), isError: true },
  { name: 'failed with a null error', content: '', data: failed(null), isError: true },
  { name: 'failed with a string as the error', content: '', data: failed('broken'), isError: true },
  { name: 'failed with an error without a message', content: '', data: failed({ code: 'failure' }), isError: true },
  { name: 'failed with a message that is no string', content: '', data: failed({ message: { text: 'broken' } }), isError: true },
];

function writeSession4(): void {
  writeSession('sd', 'Run commands', [
    ev('session.start', { sessionId: 'copilot-sess-4', context: { cwd: '/tmp/cproj', branch: 'main' } }),
    ev('session.model_change', { newModel: 'gpt-5-mini' }),
    ev('user.message', { content: 'run them all' }),
    ...COMMAND_CASES.flatMap(({ name, tool = 'bash', denied, content, data }) => [
      ev('assistant.message', { model: 'gpt-5-mini', content: '', toolRequests: [{ toolCallId: name, name: tool, arguments: {} }] }),
      ...(denied ? [ev('permission.completed', { toolCallId: name, result: { kind: 'denied-interactively-by-user' } })] : []),
      ev('tool.execution_complete', { toolCallId: name, success: true, result: { content }, ...data }),
    ]),
  ]);
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeSession1();
  writeSession2();
  writeSession3();
  writeSession4();
  writeFileSync(join(copilotHome, 'copilot-instructions.md'), '# User profile\nuser.name: Vlad\n');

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
type Session = { id: string; connectorId: string; title: string; models: string[]; totalTokens: number; totalCostUsd: number; hasSidechain: boolean };
const sessionById = async (id: string): Promise<Session> =>
  (await get('/api/sessions')).json().find((s: Session) => s.id === id);

describe('copilot session indexing', () => {
  it('lists the sessions tagged copilot, with model and workspace.yaml title', async () => {
    const sessions: Session[] = (await get('/api/sessions')).json();
    expect(sessions.map((s) => s.id).sort()).toEqual(['copilot-sess-1', 'copilot-sess-2', 'copilot-sess-3', 'copilot-sess-4']);
    for (const s of sessions) {
      expect(s.connectorId).toBe('copilot');
      expect(s.models).toContain('gpt-5-mini');
    }
    expect((await sessionById('copilot-sess-1')).title).toBe('Fix the bug');
    expect((await sessionById('copilot-sess-2')).title).toBe('Audit the project');
    expect((await sessionById('copilot-sess-3')).hasSidechain).toBe(true);
    expect((await sessionById('copilot-sess-1')).hasSidechain).toBe(false);
  });

  it('prices the shutdown session from tokenDetails and charges the no-shutdown session nothing', async () => {
    const s1 = await sessionById('copilot-sess-1');
    expect(s1.totalTokens).toBe(170);
    expect(s1.totalCostUsd).toBeCloseTo(0.0001255, 8);

    const s2 = await sessionById('copilot-sess-2');
    expect(s2.totalTokens).toBe(0);
    expect(s2.totalCostUsd).toBe(0);
  });

  it('exposes the copilot source and groups analytics by the copilot agent', async () => {
    const sources = (await get('/api/sources')).json();
    expect(sources.some((s: { id: string }) => s.id === 'copilot')).toBe(true);
    const { rows } = (await get('/api/analytics?groupBy=agent')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('copilot');
  });

  it('finds a copilot session via full-text search', async () => {
    const { sessions: results } = (await get('/api/search?q=needle')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'copilot-sess-2')).toBe(true);
  });

  it('surfaces the global copilot-instructions.md memory', async () => {
    const { global } = (await get('/api/memory')).json();
    const copilot = global.find((g: { connectorId: string }) => g.connectorId === 'copilot');
    expect(copilot).toBeTruthy();
    expect(copilot.label).toBe('GitHub Copilot CLI');
    expect(JSON.stringify(copilot.sources)).toContain('copilot-instructions.md (global)');
  });
});

describe('copilot session detail', () => {
  it('renders empty thinking, a saved screenshot, and a canonical Edit feeding Files-changed', async () => {
    const detail = (await get('/api/sessions/copilot-sess-1')).json();
    expect(detail.subagents).toEqual([]);
    expect(detail.thread[0]).toMatchObject({ role: 'user', parentUuid: null });

    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const thinking = flat.find((b: Record<string, unknown>) => b.type === 'thinking');
    expect(thinking).toBeTruthy();
    expect(thinking.thinking).toBe('');

    const att = flat.find((b: Record<string, unknown>) => b.kind === 'attachment');
    expect(att.attachment).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    });
    expect(JSON.stringify(detail.thread)).toContain('[📷 shot.png]');

    const tools = flat.filter((b: Record<string, unknown>) => b.kind === 'tool');
    const edit = tools.find((t: { name: string }) => t.name === 'Edit');
    expect(edit.input).toEqual({ file_path: '/tmp/cproj/app.ts', old_string: 'bug', new_string: 'fixed' });
    expect(JSON.stringify(edit.result.content)).toContain('updated');
  });

  it('keeps a denied edit out of Files-changed and only marks the attachment when bytes are absent', async () => {
    const detail = (await get('/api/sessions/copilot-sess-2')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    const tools = flat.filter((b: Record<string, unknown>) => b.kind === 'tool');

    expect(tools.some((t: { name: string }) => t.name === 'Edit' || t.name === 'Write')).toBe(false);
    const denied = tools.find((t: { name: string }) => t.name === 'edit');
    expect(denied).toBeTruthy();
    expect(JSON.stringify(denied.result.content)).toContain('denied');

    expect(flat.some((b: Record<string, unknown>) => b.kind === 'attachment')).toBe(false);
    expect(JSON.stringify(detail.thread)).toContain('[📷 missing.png]');
  });
});

describe('copilot refusals', () => {
  it('reads each denial kind as a refusal of the call it answers', async () => {
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const { connectors } = await import('../src/connectors/registry.js');
    const copilot = connectors.find((c) => c.id === 'copilot')!;
    const rows = await queryRows(
      await getConnection(),
      `SELECT ${copilot.refusalKindSql!('e.tool_error_text')} AS kind, p.tool_names AS tools
       FROM events e LEFT JOIN events p ON p.file_path = e.file_path AND p.uuid = e.parent_uuid
       WHERE e.session_id = 'copilot-sess-2' AND e.tool_error_count > 0
       ORDER BY e.ts`,
    );
    expect(rows).toEqual([
      { kind: 'user', tools: 'edit' },
      { kind: 'permission rule', tools: 'Bash' },
      { kind: 'assisted approval', tools: 'Bash' },
      { kind: null, tools: 'Bash' },
    ]);
  });
});

describe('copilot command exit codes', () => {
  it.each(COMMAND_CASES)('shows its own result, error $isError: $name', async ({ name, content, isError }) => {
    const detail = (await get('/api/sessions/copilot-sess-4')).json();
    const call = detail.thread
      .flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks)
      .find((b: Record<string, unknown>) => b.id === name);
    expect(call.result.content).toEqual([{ type: 'text', text: content }]);
    expect(call.result.isError).toBe(isError);
  });

  it('counts the same calls as errors in the index', async () => {
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const rows = await queryRows(
      await getConnection(),
      `SELECT tool_error_text AS text FROM events
       WHERE session_id = 'copilot-sess-4' AND tool_error_count > 0 ORDER BY ts, uuid`,
    );
    expect(rows.map((r) => r.text)).toEqual(COMMAND_CASES.filter((c) => c.isError).map((c) => c.content));
  });
});

describe('copilot subagent embedding', () => {
  type Block = Record<string, any>;
  type Run = Record<string, any>;

  it('segments the tagged run out of the main thread and nests it under a canonical Task block', async () => {
    const detail = (await get('/api/sessions/copilot-sess-3')).json();
    const flat: Block[] = detail.thread.flatMap((t: { blocks: Block[] }) => t.blocks);

    expect(JSON.stringify(detail.thread)).not.toContain('zebrafinder');
    expect(detail.thread.every((t: { isSidechain?: boolean }) => !t.isSidechain)).toBe(true);

    const task = flat.find((b) => b.kind === 'tool' && b.name === 'Task');
    expect(task.input).toEqual({
      description: 'Inspect entry point',
      subagent_type: 'explore',
      prompt: 'Find the entry point of this repo.',
    });
    expect(JSON.stringify(task.result.content)).toContain('Entry point is src/index.ts');

    const runs: Run[] = detail.subagents;
    expect(runs).toHaveLength(3);
    const run = runs.find((r) => r.agentType === 'explore');
    expect(run).toMatchObject({ description: 'Inspect entry point', toolUseId: task.id });
    expect(run.parentAgentId).toBeUndefined();
    expect(run.spawnUuid).toBeTruthy();
    expect(JSON.stringify(run.thread)).toContain('zebrafinder');
    const runBlocks: Block[] = run.thread.flatMap((t: { blocks: Block[] }) => t.blocks);
    const view = runBlocks.find((b) => b.kind === 'tool' && b.name === 'Read');
    expect(view.input.file_path).toBe('/tmp/cproj/package.json');
    expect(JSON.stringify(view.result.content)).toContain('src/index.ts');
  });

  it('nests a subagent spawned by a subagent under the inner Task call', async () => {
    const detail = (await get('/api/sessions/copilot-sess-3')).json();
    const outer = detail.subagents.find((r: Run) => r.agentId === 'call-task');
    const outerBlocks: Block[] = outer.thread.flatMap((t: { blocks: Block[] }) => t.blocks);

    const innerTask = outerBlocks.find((b) => b.kind === 'tool' && b.name === 'Task');
    expect(innerTask).toMatchObject({ id: 'call-inner' });
    expect(innerTask.input).toMatchObject({ description: 'Read the manifest', subagent_type: 'read' });
    expect(JSON.stringify(detail.thread)).not.toContain('narwhalmanifest');

    const inner = detail.subagents.find((r: Run) => r.agentId === 'call-inner');
    expect(inner).toMatchObject({
      agentType: 'read',
      description: 'Read the manifest',
      toolUseId: 'call-inner',
      parentAgentId: 'call-task',
    });
    const spawnTurn = outer.thread.find((t: { blocks: Block[] }) =>
      t.blocks.some((b: Block) => b.id === 'call-inner'),
    );
    expect(inner.spawnUuid).toBe(spawnTurn.uuid);
    expect(JSON.stringify(inner.thread)).toContain('narwhalmanifest');
  });

  it('tolerates a tagged turn with no subagent.started as a detached run', async () => {
    const detail = (await get('/api/sessions/copilot-sess-3')).json();
    const ghost = detail.subagents.find((r: Run) => r.agentId === 'call-ghost');
    expect(ghost).toBeTruthy();
    expect(JSON.stringify(ghost.thread)).toContain('ghost turn');
    expect(ghost.toolUseId).toBeUndefined();
  });

  it('finds subagent text via full-text search under the parent session', async () => {
    const { sessions: results } = (await get('/api/search?q=zebrafinder')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'copilot-sess-3')).toBe(true);
  });

  it('refuses a saved attachment whose symlink escapes files/', async () => {
    const detail = (await get('/api/sessions/copilot-sess-3')).json();
    const flat: Block[] = detail.thread.flatMap((t: { blocks: Block[] }) => t.blocks);
    expect(flat.some((b) => b.kind === 'attachment')).toBe(false);
    expect(JSON.stringify(detail.thread)).toContain('[📷 evil.png]');
    expect(JSON.stringify(detail)).not.toContain(SECRET_B64);
  });
});

describe('copilot compaction markers', () => {
  it('counts only the `compaction` reason and stamps the turn that follows it', async () => {
    const detail = (await get('/api/sessions/copilot-sess-1')).json();
    expect(detail.meta.compactionCount).toBe(1);

    const stamped = detail.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    expect(JSON.stringify(stamped[0].blocks)).toContain('carry on from the summary');
    expect(stamped[0].compaction).toEqual({});
  });

  it('reports the compaction count but no context size (session-level usage)', async () => {
    const { meta } = (await get('/api/sessions/copilot-sess-1')).json();
    expect(meta.compactionCount).toBe(1);
    expect(meta.contextTokens).toBeUndefined();
    expect(meta.contextWindow).toBeUndefined();
  });

  it('keeps a subagent compaction in its own run and out of the session count', async () => {
    const detail = (await get('/api/sessions/copilot-sess-3')).json();
    expect(detail.meta.compactionCount).toBe(0);
    expect(detail.thread.some((t: { compaction?: unknown }) => t.compaction)).toBe(false);

    const run = detail.subagents.find((r: { agentType: string }) => r.agentType === 'explore');
    const stamped = run.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    expect(JSON.stringify(stamped[0].blocks)).toContain('resumed the zebrafinder scan');
  });
});
