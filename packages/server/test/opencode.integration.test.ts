import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { filesIn, startWriter, type Writer } from './antigravity-summaries-fixture.js';
import { closeDatabaseCopies } from './close-database-copies.js';
import { copying } from './database-copy-hook.js';

vi.mock('node:fs', async (original) => (await import('./database-copy-hook.js')).hookedFs(await original()));
vi.mock('node:child_process', async (original) => (await import('./database-copy-hook.js')).hookedChildProcess(await original()));

const work = mkdtempSync(join(tmpdir(), 'claudescope-opencode-'));
const ocDataDir = join(work, 'opencode');

process.env.OPENCODE_DATA_DIR = ocDataDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const PNG_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const UPDATE_PATCH = [
  'Index: /tmp/ocproj/a.txt',
  '===================================================================',
  '--- /tmp/ocproj/a.txt',
  '+++ /tmp/ocproj/a.txt',
  '@@ -1,2 +1,2 @@',
  ' keep this line',
  '-old line',
  '+new line',
].join('\n');

const ADD_PATCH = [
  'Index: /tmp/ocproj/new.txt',
  '===================================================================',
  '--- /tmp/ocproj/new.txt',
  '+++ /tmp/ocproj/new.txt',
  '@@ -0,0 +1,1 @@',
  '+hello world',
].join('\n');

const TIMEOUT_TEXT =
  '(no output)\n\n<shell_metadata>\nshell tool terminated command after exceeding timeout 500 ms.\n</shell_metadata>';

const completed = (command: string, output: string, metadata: unknown): Record<string, unknown> => ({
  status: 'completed', input: { command, description: 'run' }, output, metadata, title: command,
});

const ran = (command: string, output: string, exit: unknown): Record<string, unknown> =>
  completed(command, output, { output, exit, truncated: false });

const COMMANDS: [name: string, tool: string, state: Record<string, unknown>, text: string, isError: boolean][] = [
  ['a failed command with output', 'bash', ran('echo before; exit 3', 'before\n', 3), 'Exit code: 3\nbefore\n', true],
  ['a failed command without output', 'bash', ran('false', '(no output)', 1), 'Exit code: 1\n(no output)', true],
  ['exit 0, whatever the output says', 'bash', ran('cat old.log', 'Exit code: 1\nbad', 0), 'Exit code: 1\nbad', false],
  ['a timeout, with a null exit', 'bash', ran('sleep 5', TIMEOUT_TEXT, null), TIMEOUT_TEXT, false],
  ['a command the user ran, without an exit', 'bash', { ...completed('make', 'make: *** Error 2', { output: 'make: *** Error 2' }), title: '' }, 'make: *** Error 2', false],
  ['an exit that is not a number', 'bash', ran('ls', 'a', '3'), 'a', false],
  ['metadata that is not an object', 'bash', completed('ls', 'b', null), 'b', false],
  ['another tool with an exit', 'docs_run', ran('ls', 'c', 3), 'c', false],
  ['the status error', 'bash', { status: 'error', input: { command: 'ls' }, error: 'Tool execution aborted' }, 'Tool execution aborted', true],
];

const SCHEMA = `
  CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
`;

function writeDb(): void {
  mkdirSync(ocDataDir, { recursive: true });
  const db = new DatabaseSync(join(ocDataDir, 'opencode.db'));
  db.exec(SCHEMA);
  const ses = db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)');
  ses.run('ses_test1', '/tmp/ocproj', 'Test session', null, 1000, 3000);
  ses.run('ses_child1', '/tmp/ocproj', 'Inspect entry point (@explore subagent)', 'ses_test1', 2500, 2900);
  ses.run('ses_gchild1', '/tmp/ocproj', 'Read the manifest (@read subagent)', 'ses_child1', 2750, 2900);
  ses.run('ses_dangling', '/tmp/ocproj', 'Dangling child', 'ses_ghost', 4000, 4100);
  ses.run('ses_cyc1', '/tmp/ocproj', 'Cycle one', 'ses_cyc2', 5000, 5100);
  ses.run('ses_cyc2', '/tmp/ocproj', 'Cycle two', 'ses_cyc1', 5000, 5100);
  ses.run('ses_exit', '/tmp/ocexit', 'Exit codes', null, 6000, 6100);

  const msg = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
  msg.run('u1', 'ses_test1', 1000, 1000, JSON.stringify({ role: 'user', time: { created: 1000 } }));
  msg.run('a1', 'ses_test1', 2000, 2000, JSON.stringify({
    role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2000 },
    tokens: { total: 1550, input: 1000, output: 50, reasoning: 200, cache: { write: 0, read: 300 } },
  }));

  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)');
  part.run('p1', 'u1', 'ses_test1', 1001, 1001, JSON.stringify({ type: 'text', text: 'inspect and patch /tmp/ocproj — see screenshot' }));
  part.run('p2', 'u1', 'ses_test1', 1002, 1002, JSON.stringify({ type: 'file', mime: 'image/png', filename: 'clipboard', url: PNG_URL }));
  part.run('p3', 'a1', 'ses_test1', 2001, 2001, JSON.stringify({ type: 'reasoning', text: 'I will patch a.txt and add new.txt' }));
  part.run('p4', 'a1', 'ses_test1', 2002, 2002, JSON.stringify({ type: 'text', text: 'Done — patched and read.' }));
  part.run('p5', 'a1', 'ses_test1', 2003, 2003, JSON.stringify({
    type: 'tool', tool: 'apply_patch', callID: 'call_p',
    state: {
      status: 'completed', input: { patchText: '*** Begin Patch\n…\n*** End Patch' },
      output: 'Success. Updated the following files:\nM a.txt\nA new.txt',
      metadata: {
        files: [
          { filePath: '/tmp/ocproj/a.txt', relativePath: 'a.txt', type: 'update', patch: UPDATE_PATCH },
          { filePath: '/tmp/ocproj/new.txt', relativePath: 'new.txt', type: 'add', patch: ADD_PATCH },
        ],
      },
    },
  }));
  part.run('p6', 'a1', 'ses_test1', 2004, 2004, JSON.stringify({
    type: 'tool', tool: 'read', callID: 'call_r',
    state: {
      status: 'completed', input: { filePath: '/tmp/ocproj/a.txt', offset: 1, limit: 10 },
      output: '<path>/tmp/ocproj/a.txt</path>\n<type>file</type>\n<content>\n1: keep this line\n2: new line\n</content>\n\n(End of file - total 2 lines)',
    },
  }));
  part.run('p7', 'a1', 'ses_test1', 2005, 2005, JSON.stringify({
    type: 'step-finish', tokens: { total: 1550, input: 1000, output: 50, reasoning: 200, cache: { write: 0, read: 300 } }, cost: 0,
  }));

  msg.run('a2', 'ses_test1', 2500, 2500, JSON.stringify({
    role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2500 },
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
  }));
  part.run('p8', 'a2', 'ses_test1', 2501, 2501, JSON.stringify({
    type: 'tool', tool: 'task', callID: 'call_t',
    state: {
      status: 'completed',
      input: {
        description: 'Inspect entry point',
        prompt: 'Find the app entry point and report it.',
        subagent_type: 'explore', task_id: '', command: 'inspect the codebase entry point',
      },
      output: 'Entry point is packages/server/src/index.ts',
      metadata: {
        sessionId: 'ses_child1', parentSessionId: 'ses_test1',
        model: { modelID: 'gpt-5.4-mini-fast', providerID: 'openai' },
      },
    },
  }));

  msg.run('cu1', 'ses_child1', 2600, 2600, JSON.stringify({ role: 'user', time: { created: 2600 } }));
  part.run('cp1', 'cu1', 'ses_child1', 2601, 2601, JSON.stringify({ type: 'text', text: 'Find the app entry point and report it.' }));
  msg.run('ca1', 'ses_child1', 2700, 2700, JSON.stringify({
    role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2700 },
    tokens: { total: 110, input: 100, output: 10, reasoning: 0, cache: { write: 0, read: 0 } },
  }));
  part.run('cp2', 'ca1', 'ses_child1', 2701, 2701, JSON.stringify({
    type: 'text', text: 'The xylophone entry point is packages/server/src/index.ts',
  }));

  msg.run('ca2', 'ses_child1', 2750, 2750, JSON.stringify({
    role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2750 },
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
  }));
  part.run('cp3', 'ca2', 'ses_child1', 2751, 2751, JSON.stringify({
    type: 'tool', tool: 'task', callID: 'call_t2',
    state: {
      status: 'completed',
      input: { description: 'Read the manifest', prompt: 'Read package.json and report.', subagent_type: 'read' },
      output: 'The manifest names src/index.ts',
      metadata: { sessionId: 'ses_gchild1', parentSessionId: 'ses_child1' },
    },
  }));
  msg.run('gu1', 'ses_gchild1', 2800, 2800, JSON.stringify({ role: 'user', time: { created: 2800 } }));
  part.run('gp1', 'gu1', 'ses_gchild1', 2801, 2801, JSON.stringify({ type: 'text', text: 'Read package.json and report.' }));
  msg.run('ga1', 'ses_gchild1', 2810, 2810, JSON.stringify({
    role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2810 },
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
  }));
  part.run('gp2', 'ga1', 'ses_gchild1', 2811, 2811, JSON.stringify({
    type: 'text', text: 'The platypusmanifest names packages/server/src/index.ts',
  }));

  msg.run('du1', 'ses_dangling', 4000, 4000, JSON.stringify({ role: 'user', time: { created: 4000 } }));
  part.run('dp1', 'du1', 'ses_dangling', 4001, 4001, JSON.stringify({ type: 'text', text: 'orphaned child prompt' }));
  msg.run('y1u', 'ses_cyc1', 5000, 5000, JSON.stringify({ role: 'user', time: { created: 5000 } }));
  part.run('y1p', 'y1u', 'ses_cyc1', 5001, 5001, JSON.stringify({ type: 'text', text: 'cycle one prompt' }));
  const failed: [string, string][] = [
    ['bash', 'The user rejected permission to use this specific tool call.'],
    ['edit', 'Error: The user rejected permission to use this specific tool call. You may try again with different parameters.'],
    ['bash', 'The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{"permission":"bash","pattern":"git push*","action":"deny"}]'],
    ['bash', 'Tool execution failed: The user rejected permission to use this specific tool call.'],
  ];
  failed.forEach(([tool, error], i) => {
    const t = 5010 + i * 10;
    msg.run(`y1a${i}`, 'ses_cyc1', t, t, JSON.stringify({ role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: t } }));
    part.run(`y1t${i}`, `y1a${i}`, 'ses_cyc1', t + 1, t + 1, JSON.stringify({
      type: 'tool', tool, callID: `call_f${i}`, state: { status: 'error', input: {}, error, time: { start: t, end: t + 1 } },
    }));
  });
  msg.run('y2u', 'ses_cyc2', 5000, 5000, JSON.stringify({ role: 'user', time: { created: 5000 } }));
  part.run('y2p', 'y2u', 'ses_cyc2', 5001, 5001, JSON.stringify({ type: 'text', text: 'cycle two prompt' }));
  msg.run('x1', 'ses_exit', 6000, 6000, JSON.stringify({ role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 6000 } }));
  COMMANDS.forEach(([, tool, state], i) => {
    part.run(`x1t${i}`, 'x1', 'ses_exit', 6001 + i, 6001 + i, JSON.stringify({ type: 'tool', tool, callID: `call_x${i}`, state }));
  });
  db.close();
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeDb();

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
  closeDatabaseCopies();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('opencode session indexing', () => {
  it('lists the SQLite-sourced sessions; task children fold, degraded links stay standalone', async () => {
    const sessions = (await get('/api/sessions')).json();
    expect(sessions.map((s: { id: string }) => s.id).sort()).toEqual([
      'ses_cyc1', 'ses_cyc2', 'ses_dangling', 'ses_exit', 'ses_test1',
    ]);
    const parent = sessions.find((s: { id: string }) => s.id === 'ses_test1');
    expect(parent.connectorId).toBe('opencode');
    expect(parent.models).toContain('gpt-5.4-mini-fast');
    expect(parent.title).toBe('Test session');
    expect(parent.hasSidechain).toBe(true);
  });

  it('tags the project, exposes the source, and groups analytics by agent/model', async () => {
    expect((await get('/api/projects')).json()[0].connectorIds).toContain('opencode');
    expect((await get('/api/sources')).json().some((s: { id: string }) => s.id === 'opencode')).toBe(true);
    const byAgent = (await get('/api/analytics?groupBy=agent')).json().rows.map((r: { key: string }) => r.key);
    expect(byAgent).toContain('opencode');
    const byModel = (await get('/api/analytics?groupBy=model')).json().rows.map((r: { key: string }) => r.key);
    expect(byModel).toContain('gpt-5.4-mini-fast');
  });

  it('folds reasoning into output, prices gpt-5.4-mini-fast, and counts child tokens', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'ses_test1');
    expect(s.totalTokens).toBe(1660);
    expect(s.totalCostUsd).toBeCloseTo(0.0020175, 6);
  });

  it('exposes the per-message provider without flagging a non-local one', async () => {
    const s = (await get('/api/sessions')).json().find((x: { id: string }) => x.id === 'ses_test1');
    expect(s.providers).toEqual(['openai']);
    expect(s.hasLocalProvider).toBeFalsy();
  });

  it('finds the session via full-text search, including subagent text under the parent', async () => {
    const { sessions: results } = (await get('/api/search?q=patched')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'ses_test1')).toBe(true);
    const { sessions: sub } = (await get('/api/search?q=xylophone')).json();
    expect(sub.some((r: { sessionId: string }) => r.sessionId === 'ses_test1')).toBe(true);
    expect(sub.every((r: { sessionId: string }) => r.sessionId !== 'ses_child1')).toBe(true);
  });
});

describe('opencode session detail', () => {
  it('renders reasoning, apply_patch→canonical edits, read, and the screenshot', async () => {
    const detail = (await get('/api/sessions/ses_test1')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const thinking = flat.find((b: Record<string, unknown>) => b.type === 'thinking');
    expect(thinking?.thinking).toContain('I will patch');

    const tools = flat.filter((b: Record<string, unknown>) => b.kind === 'tool');
    const multi = tools.find((t: { name: string }) => t.name === 'MultiEdit');
    expect(multi.input.file_path).toBe('/tmp/ocproj/a.txt');
    expect(multi.input.edits[0]).toEqual({
      old_string: 'keep this line\nold line',
      new_string: 'keep this line\nnew line',
    });
    const write = tools.find((t: { name: string }) => t.name === 'Write');
    expect(write.input).toMatchObject({ file_path: '/tmp/ocproj/new.txt', content: 'hello world' });

    expect(JSON.stringify(multi.result.content)).toContain('Updated a.txt');
    expect(JSON.stringify(write.result.content)).toContain('Created new.txt');
    expect(JSON.stringify(detail.thread)).not.toContain('Success. Updated the following files');

    const read = tools.find((t: { name: string }) => t.name === 'Read');
    expect(read.input.file_path).toBe('/tmp/ocproj/a.txt');
    const readResult = JSON.stringify(read.result.content);
    expect(readResult).toContain('keep this line');
    expect(readResult).not.toContain('<path>');
    expect(readResult).not.toContain('<content>');

    const img = flat.find(
      (b: Record<string, unknown>) =>
        b.kind === 'attachment' && (b.attachment as { type?: string })?.type === 'image',
    );
    expect((img.attachment as { source: { url: string } }).source.url).toBe(PNG_URL);
  });

  it('embeds the task-spawned child as a subagent anchored to its Task block', async () => {
    const detail = (await get('/api/sessions/ses_test1')).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    const task = flat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Task');
    expect(task.input).toMatchObject({ description: 'Inspect entry point', subagent_type: 'explore' });

    expect(detail.subagents).toHaveLength(2);
    const run = detail.subagents[0];
    expect(run).toMatchObject({
      agentId: 'ses_child1',
      agentType: 'explore',
      description: 'Inspect entry point',
    });
    expect(run.toolUseId).toBe(task.id);
    expect(run.parentAgentId).toBeUndefined();
    expect(JSON.stringify(run.thread)).toContain('xylophone');
    expect(JSON.stringify(detail.thread)).not.toContain('xylophone');
  });

  it('nests a task-spawned grandchild under the Task call in its parent run', async () => {
    const detail = (await get('/api/sessions/ses_test1')).json();
    const child = detail.subagents.find((r: { agentId: string }) => r.agentId === 'ses_child1');
    const innerTask = child.thread
      .flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks)
      .find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Task');
    expect(innerTask.input).toMatchObject({ description: 'Read the manifest', subagent_type: 'read' });

    const grandchild = detail.subagents.find((r: { agentId: string }) => r.agentId === 'ses_gchild1');
    expect(grandchild).toMatchObject({
      agentType: 'read',
      description: 'Read the manifest',
      toolUseId: innerTask.id,
      parentAgentId: 'ses_child1',
    });
    expect(JSON.stringify(grandchild.thread)).toContain('platypusmanifest');
    expect(JSON.stringify(detail.thread)).not.toContain('platypusmanifest');
  });

  it('serves a degraded (dangling-parent) child as its own session', async () => {
    const detail = (await get('/api/sessions/ses_dangling')).json();
    expect(detail.subagents).toEqual([]);
    expect(JSON.stringify(detail.thread)).toContain('orphaned child prompt');
  });
});

describe('opencode refusals', () => {
  it('keeps the error of a failed call and reads who refused it', async () => {
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const { connectors } = await import('../src/connectors/registry.js');
    const opencode = connectors.find((c) => c.id === 'opencode')!;
    const rows = await queryRows(
      await getConnection(),
      `SELECT ${opencode.refusalKindSql!('e.tool_error_text')} AS kind, p.tool_names AS tools
       FROM events e LEFT JOIN events p ON p.file_path = e.file_path AND p.uuid = e.parent_uuid
       WHERE e.session_id = 'ses_cyc1' AND e.tool_error_count > 0
       ORDER BY e.ts`,
    );
    expect(rows).toEqual([
      { kind: 'user', tools: 'Bash' },
      { kind: 'user', tools: 'edit' },
      { kind: 'permission rule', tools: 'Bash' },
      { kind: null, tools: 'Bash' },
    ]);
  });
});

describe('opencode command exit codes', () => {
  it.each(COMMANDS.map(([name, , , text, isError], i) => [name, i, text, isError] as const))(
    'shows the result of %s',
    async (_name, i, text, isError) => {
      const detail = (await get('/api/sessions/ses_exit')).json();
      const call = detail.thread
        .flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks)
        .find((b: { id?: string }) => b.id === `call_x${i}`);
      expect(call.result).toMatchObject({ isError, content: [{ type: 'text', text }] });
    },
  );

  it('counts only the failed calls as errors', async () => {
    const session = (await get('/api/sessions')).json().find((s: { id: string }) => s.id === 'ses_exit');
    const { rows } = (await get(`/api/analytics/errors?project=${encodeURIComponent(session.projectId)}`)).json();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ connectorId: 'opencode', sessions: 1, toolCalls: COMMANDS.length, toolErrors: 3 });
  });
});

describe('opencode session fingerprint', () => {
  it('probes synthetic <dbPath>#<id> paths via SQLite and flips on new rows without a reindex', async () => {
    const before = (await get('/api/sessions/ses_test1/fingerprint')).json();
    expect(before.fingerprint).toMatch(/^[0-9a-f]{40}$/);
    expect(before.lastModifiedMs).toBe(3000);

    const db = new DatabaseSync(join(ocDataDir, 'opencode.db'));
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
      'p_live', 'a1', 'ses_test1', 9999, 9999,
      JSON.stringify({ type: 'text', text: 'streamed in later' }),
    );
    db.close();

    const after = (await get('/api/sessions/ses_test1/fingerprint')).json();
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.lastModifiedMs).toBe(9999);
  });
});

describe('opencode in-flight tool parts', () => {
  it('leaves a running call open and never fans an unconfirmed apply_patch into edits', async () => {
    const { buildEvents } = await import('../src/connectors/opencode/normalize.js');
    const part = (data: unknown): string => JSON.stringify(data);
    const events = buildEvents({
      id: 'ses_live',
      directory: '/tmp/ocproj',
      title: 'Live',
      parentId: null,
      rootId: 'ses_live',
      messages: [{ id: 'a1', data: part({ role: 'assistant', time: { created: 1000 } }) }],
      partsByMessage: new Map([
        [
          'a1',
          [
            part({ type: 'tool', tool: 'bash', callID: 'call_b', state: { status: 'running', input: { command: 'sleep 9' } } }),
            part({
              type: 'tool', tool: 'apply_patch', callID: 'call_p',
              state: { status: 'running', input: {}, metadata: { files: [{ filePath: '/x', type: 'add', patch: '' }] } },
            }),
          ],
        ],
      ]),
    });
    expect(events).toHaveLength(1);
    const content = (events[0] as { message: { content: { type: string; name?: string }[] } }).message.content;
    expect(content.map((b) => b.name)).toEqual(['Bash', 'apply_patch']);
  });
});

describe('opencode database', () => {
  const COPY_IDLE_MS = 60_000;
  const cacheDir = join(work, 'home', 'cache');
  const copies = (): string[] => readdirSync(cacheDir).filter((name) => name.startsWith('db-copy-'));
  let db: typeof import('../src/connectors/opencode/db.js');
  let n = 0;
  let dir: string;
  let path: string;
  let writer: Writer | undefined;

  beforeAll(async () => {
    db = await import('../src/connectors/opencode/db.js');
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    dir = join(work, `app-${++n}`);
    mkdirSync(dir);
    path = join(dir, 'opencode.db');
  });
  afterEach(async () => {
    copying.before = undefined;
    closeDatabaseCopies();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await writer?.close();
    writer = undefined;
  });

  const sessionSql = (id: string): string => `INSERT INTO session VALUES ('${id}', '/tmp/p', 'Title ${id}', NULL, 1000, 1000)`;
  const messageSql = (session: string, i: number): string =>
    `INSERT INTO message VALUES ('m${i}', '${session}', ${i}, ${i}, 'message ${i}');
     INSERT INTO part VALUES ('p${i}', 'm${i}', '${session}', ${i}, ${i}, 'part ${i}')`;
  const closedDb = (...sql: string[]): void => {
    const own = new DatabaseSync(path);
    own.exec(`PRAGMA journal_mode=WAL; ${[SCHEMA, ...sql].join(';')}`);
    own.close();
  };
  const readAll = (id: string) => ({
    listed: db.listSessions(path),
    stat: db.statSession(path, id),
    messages: db.readSession(path, id)?.messages.map((m) => m.data),
    parts: [...(db.readSession(path, id)?.partsByMessage.values() ?? [])].flat(),
  });
  const withMessages = (...at: number[]) => {
    const stat = { mtimeMs: Math.max(1000, ...at), size: at.length * 2 };
    return {
      listed: [{ id: 'ses_a', ...stat }],
      stat,
      messages: at.map((i) => `message ${i}`),
      parts: at.map((i) => `part ${i}`),
    };
  };

  it('is read without a change in its folder while opencode is closed', () => {
    closedDb(sessionSql('ses_a'), messageSql('ses_a', 2000));
    const before = filesIn(dir);
    expect(Object.keys(before)).toEqual([path]);
    for (const read of [
      () => db.listSessions(path),
      () => db.statSession(path, 'ses_a'),
      () => db.readSession(path, 'ses_a'),
    ]) {
      read();
      expect(filesIn(dir)).toEqual(before);
    }
    expect(readAll('ses_a')).toEqual(withMessages(2000));
    expect(filesIn(dir)).toEqual(before);
  });

  it('is read with every committed row, and without a change in its folder, while opencode writes', async () => {
    closedDb(sessionSql('ses_a'));
    writer = await startWriter(path);
    const main = readFileSync(path);
    const written: number[] = [];
    for (const at of [2000, 3000, 4000]) {
      await writer.exec(messageSql('ses_a', at));
      written.push(at);
      const before = filesIn(dir);
      expect(readAll('ses_a')).toEqual(withMessages(...written));
      expect(filesIn(dir)).toEqual(before);
    }
    expect(readFileSync(path).equals(main)).toBe(true);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);

    await writer.exec(sessionSql('ses_b'));
    expect(db.listSessions(path).map((s) => s.id).sort()).toEqual(['ses_a', 'ses_b']);
  });

  it('has no sessions when it is missing', () => {
    const nothing = () => [db.listSessions(path), db.statSession(path, 'ses_a'), db.readSession(path, 'ses_a')];
    expect(nothing()).toEqual([[], null, null]);
    expect(existsSync(path)).toBe(false);
    closedDb(sessionSql('ses_a'));
    expect(readAll('ses_a')).toEqual(withMessages());
    rmSync(path);
    expect(nothing()).toEqual([[], null, null]);
    expect(filesIn(dir)).toEqual({});
  });

  it.each([
    ['cannot be read', () => mkdirSync(path)],
    ['is no database', () => writeFileSync(path, 'not a database, but long enough to hold a header '.repeat(100))],
    ['is empty', () => writeFileSync(path, '')],
  ])('fails to list while it %s, and lists again once it is good', (_, damage) => {
    damage();
    expect(() => db.listSessions(path)).toThrow();
    rmSync(path, { recursive: true });
    closedDb(sessionSql('ses_a'));
    const good = readFileSync(path);
    const sessions = withMessages().listed;
    expect(db.listSessions(path)).toEqual(sessions);

    rmSync(path);
    damage();
    for (let i = 0; i < 2; i++) expect(() => db.listSessions(path)).toThrow();
    rmSync(path, { recursive: true });
    writeFileSync(path, good);
    expect(db.listSessions(path)).toEqual(sessions);
  });

  it('is not copied again to list its sessions while it is unchanged', () => {
    closedDb(sessionSql('ses_a'));
    closeDatabaseCopies();
    expect(db.listSessions(path)).toEqual(withMessages().listed);
    expect(copies()).toHaveLength(1);
    vi.advanceTimersByTime(COPY_IDLE_MS);
    expect(copies()).toEqual([]);
    expect(db.listSessions(path)).toEqual(withMessages().listed);
    expect(copies()).toEqual([]);

    const own = new DatabaseSync(path);
    own.exec(messageSql('ses_a', 2000));
    own.close();
    expect(db.listSessions(path)).toEqual(withMessages(2000).listed);
  });

  const isDatabase = (from: string): boolean => from === realpathSync(path);
  const idsListed = (): string[] => db.listSessions(path).map((s) => s.id).sort();

  it('is copied once per 20 times the copying time while it is large and opencode writes', () => {
    const COPYING_MS = 10_000;
    const STEP_MS = 5_000;
    closedDb(sessionSql('ses_0'), `CREATE TABLE filler AS SELECT zeroblob(${16 << 20}) AS b`);
    let now = 1;
    let step = 0;
    const copiedAt: number[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    copying.before = (from) => {
      if (!isDatabase(from)) return;
      now += COPYING_MS;
      copiedAt.push(step);
    };
    const own = new DatabaseSync(path);
    try {
      const pause = (20 * COPYING_MS) / STEP_MS;
      for (; step <= 2 * pause; step++) {
        expect(idsListed()).toHaveLength(1 + Math.floor(step / pause) * pause);
        own.exec(sessionSql(`ses_${step + 1}`));
        now += STEP_MS;
        vi.advanceTimersByTime(STEP_MS);
      }
      expect(copiedAt).toEqual([0, pause, 2 * pause]);
    } finally {
      own.close();
    }
  });

  it('lists the sessions of the earlier copy while opencode writes during each copy, and the new ones after that', () => {
    closedDb(sessionSql('ses_a'));
    expect(idsListed()).toEqual(['ses_a']);
    const write = (sql: string): void => {
      const own = new DatabaseSync(path);
      own.exec(sql);
      own.close();
    };
    write(sessionSql('ses_b'));
    let n = 0;
    copying.before = (from) => {
      if (isDatabase(from)) write(messageSql('ses_a', 2000 + ++n));
    };
    for (let i = 0; i < 2; i++) expect(idsListed()).toEqual(['ses_a']);
    expect(n).toBeGreaterThan(0);
    copying.before = undefined;
    expect(idsListed()).toEqual(['ses_a', 'ses_b']);
  });

  it('goes on listing the earlier sessions while it is large and each later copy fails because opencode writes', () => {
    const COPYING_MS = 4_000;
    const STEP_MS = 5_000;
    closedDb(sessionSql('ses_0'), `CREATE TABLE filler AS SELECT zeroblob(${16 << 20}) AS b`);
    let now = 1;
    let step = 0;
    let written = 0;
    let failing = true;
    const copiedAt = new Set<number>();
    const own = new DatabaseSync(path);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    copying.before = (from) => {
      if (!isDatabase(from)) return;
      now += COPYING_MS;
      copiedAt.add(step);
      // Only a checkpoint changes the database itself.
      if (step > 0 && failing) own.exec(`${sessionSql(`ses_${++written}`)}; PRAGMA wal_checkpoint(TRUNCATE)`);
    };
    const tick = (): void => {
      own.exec(sessionSql(`ses_${++written}`));
      now += STEP_MS;
      vi.advanceTimersByTime(STEP_MS);
      step += 1;
    };
    try {
      // The first copy, and two that failed after it.
      for (; copiedAt.size < 3; tick()) {
        expect(step).toBeLessThan(500);
        expect([step, idsListed()]).toEqual([step, ['ses_0']]);
      }
      // Each pause is longer than the minute after which an unused copy is deleted.
      const [, second, third] = [...copiedAt] as [number, number, number];
      expect(second * STEP_MS).toBeGreaterThan(COPY_IDLE_MS);
      expect((third - second) * STEP_MS).toBeGreaterThan(COPY_IDLE_MS);
      failing = false;
      for (; copiedAt.size < 4; tick()) {
        expect(step).toBeLessThan(1000);
        const ids = idsListed();
        expect([step, ids.length]).toEqual([step, copiedAt.size < 4 ? 1 : written + 1]);
      }
    } finally {
      own.close();
    }
  });
});
