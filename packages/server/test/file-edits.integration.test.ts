import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import { jsonl } from './helpers.js';
import { a2ux, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-fedits-'));
const projectsDir = join(work, 'projects');
const codexDir = join(work, 'codex');
const junieDir = join(work, 'junie');
const copilotDir = join(work, 'copilot');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.JUNIE_SESSIONS_DIR = junieDir;
process.env.COPILOT_SESSIONS_DIR = copilotDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const execApplyPatch = (patch: string): string =>
  `const patch = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(patch));`;

const CWD = '/tmp/feditsproj';

function asst(opts: {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  blocks: unknown[];
  forkedFrom?: { sessionId: string; messageUuid: string };
}): Record<string, unknown> {
  const line: Record<string, unknown> = {
    type: 'assistant',
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: CWD,
    isSidechain: false,
    message: { role: 'assistant', model: 'claude-opus-4-8', content: opts.blocks },
  };
  if (opts.forkedFrom) line.forkedFrom = opts.forkedFrom;
  return line;
}

function user(opts: {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  content: unknown;
  forkedFrom?: { sessionId: string; messageUuid: string };
}): Record<string, unknown> {
  const line: Record<string, unknown> = {
    type: 'user',
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: CWD,
    isSidechain: false,
    message: { role: 'user', content: opts.content },
  };
  if (opts.forkedFrom) line.forkedFrom = opts.forkedFrom;
  return line;
}

function claudeLines(sessionId: string, forkedFrom?: string): unknown[] {
  const fork = forkedFrom
    ? (uuid: string) => ({ forkedFrom: { sessionId: forkedFrom, messageUuid: uuid } })
    : () => ({});
  return [
    user({ uuid: 'u0', parentUuid: null, sessionId, timestamp: ts(0), content: 'fix the bug', ...fork('u0') }),
    asst({
      uuid: 'a1', parentUuid: 'u0', sessionId, timestamp: ts(1), ...fork('a1'),
      blocks: [
        { type: 'tool_use', id: 'toolu_edit1', name: 'Edit', input: {
          file_path: `${CWD}/src/app.ts`, old_string: 'one\ntwo', new_string: 'one\nTWO\nthree',
        } },
      ],
    }),
    user({
      uuid: 'u2', parentUuid: 'a1', sessionId, timestamp: ts(2), ...fork('u2'),
      content: [{ type: 'tool_result', tool_use_id: 'toolu_edit1', content: 'ok' }],
    }),
    asst({
      uuid: 'a3', parentUuid: 'u2', sessionId, timestamp: ts(3), ...fork('a3'),
      blocks: [{ type: 'tool_use', id: 'toolu_bash1', name: 'Bash', input: { command: 'npm test' } }],
    }),
    user({
      uuid: 'u4', parentUuid: 'a3', sessionId, timestamp: ts(4), ...fork('u4'),
      content: [{ type: 'tool_result', tool_use_id: 'toolu_bash1', content: '1 test failed', is_error: true }],
    }),
    asst({
      uuid: 'a5', parentUuid: 'u4', sessionId, timestamp: ts(5), ...fork('a5'),
      blocks: [
        { type: 'tool_use', id: 'toolu_write1', name: 'Write', input: {
          file_path: `${CWD}/notes.md`, content: 'alpha\nbeta\ngamma',
        } },
      ],
    }),
  ];
}

function writeFixtures(): void {
  const proj = join(projectsDir, 'enc-fedits');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'sessOrig.jsonl'), jsonl(claudeLines('sessOrig')));
  writeFileSync(join(proj, 'sessFork.jsonl'), jsonl(claudeLines('sessFork', 'sessOrig')));

  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const parentRecords: unknown[] = [
    { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-fe-1', cwd: '/tmp/codexfe', cli_version: '0.122.0', model_provider: 'openai', git: { branch: 'main' } } },
    { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4', cwd: '/tmp/codexfe' } },
    { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch things' }] } },
    { type: 'response_item', timestamp: ts(3), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_ap1', input: execApplyPatch('*** Begin Patch\n*** Add File: /tmp/codexfe/notes.md\n+hello\n+world\n*** Update File: /tmp/codexfe/src/app.ts\n@@\n context line\n-old value\n+new value\n*** End Patch') } },
    { type: 'response_item', timestamp: ts(4), payload: { type: 'custom_tool_call_output', call_id: 'call_ap1', is_error: false, output: [
      { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: '{}' },
    ] } },
    { type: 'response_item', timestamp: ts(5), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_ap2', input: '*** Begin Patch\n*** Update File: /tmp/codexfe/single.ts\n@@\n-a\n+b\n*** End Patch' } },
    { type: 'response_item', timestamp: ts(6), payload: { type: 'custom_tool_call_output', call_id: 'call_ap2', output: 'Done!' } },
    { type: 'response_item', timestamp: ts(7), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'patched' }] } },
  ];
  writeFileSync(
    join(dir, 'rollout-2026-01-01T10-00-00-019db3da-f840-7142-a548-5bd30f5fe572.jsonl'),
    jsonl(parentRecords),
  );

  const forkedCopy = (atSec: number): unknown[] =>
    parentRecords.slice(1).map((r) => ({ ...(r as object), timestamp: ts(atSec) }));
  writeFileSync(
    join(dir, 'rollout-2026-01-01T10-00-20-019db3da-f840-7142-a548-5bd30f5fe573.jsonl'),
    jsonl([
      { type: 'session_meta', timestamp: ts(20), payload: { id: 'codex-fe-0-fork', forked_from_id: 'codex-fe-1', cwd: '/tmp/codexfe', model_provider: 'openai' } },
      { ...(parentRecords[0] as object), timestamp: ts(20) },
      ...forkedCopy(20),
      { type: 'response_item', timestamp: ts(21), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now the fork' }] } },
      { type: 'response_item', timestamp: ts(22), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_fork1', input: '*** Begin Patch\n*** Update File: /tmp/codexfe/fork-only.ts\n@@\n-a\n+b\n*** End Patch' } },
      { type: 'response_item', timestamp: ts(23), payload: { type: 'custom_tool_call_output', call_id: 'call_fork1', output: 'Done!' } },
    ]),
  );
  writeFileSync(
    join(dir, 'rollout-2026-01-01T10-00-30-019db3da-f840-7142-a548-5bd30f5fe574.jsonl'),
    jsonl([
      { type: 'session_meta', timestamp: ts(30), payload: { id: 'codex-fe-child', forked_from_id: 'codex-fe-1', cwd: '/tmp/codexfe', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'codex-fe-1', depth: 1, agent_role: 'worker' } } } } },
      { ...(parentRecords[0] as object), timestamp: ts(30) },
      ...forkedCopy(30),
      { type: 'response_item', timestamp: ts(31), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'child done' }] } },
    ]),
  );

  writeFileSync(
    join(dir, 'rollout-2026-01-01T10-00-40-019db3da-f840-7142-a548-5bd30f5fe575.jsonl'),
    jsonl([
      { type: 'session_meta', timestamp: ts(40), payload: { id: 'codex-fe-reuse', cwd: '/tmp/codexreuse', model_provider: 'ollama' } },
      ...[41, 43].flatMap((at) => [
        { type: 'response_item', timestamp: ts(at), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_0', input: `*** Begin Patch\n*** Update File: /tmp/codexreuse/reuse.ts\n@@\n-v${at}\n+w${at}\n*** End Patch` } },
        { type: 'response_item', timestamp: ts(at + 1), payload: { type: 'custom_tool_call_output', call_id: 'call_0', output: 'Done!' } },
      ]),
    ]),
  );

  const JUNIE_ID = 'session-260101-100000-fedits';
  const before = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const after = before.replace('line 5', 'line five');
  mkdirSync(join(junieDir, JUNIE_ID), { recursive: true });
  writeFileSync(
    join(junieDir, 'index.jsonl'),
    jsonl([{ sessionId: JUNIE_ID, createdAt: Date.UTC(2026, 0, 1, 10, 0, 0), updatedAt: Date.UTC(2026, 0, 1, 10, 0, 9), projectDir: '/tmp/junfe', taskName: 'edit a file' }]),
  );
  writeFileSync(
    join(junieDir, JUNIE_ID, 'events.jsonl'),
    jsonl([
      { kind: 'UserPromptEvent', prompt: 'change line 5' },
      a2ux({
        kind: 'FileChangesBlockUpdatedEvent',
        stepId: 'step-E',
        status: 'COMPLETED',
        changes: [{
          beforeContent: { kind: 'TextFileContent', text: before },
          afterContent: { kind: 'TextFileContent', text: after },
          beforeRelativePath: 'src/big.ts',
          afterRelativePath: 'src/big.ts',
        }],
      }, 3),
      { kind: 'TaskState', state: 'COMPLETED', timestampMs: Date.UTC(2026, 0, 1, 10, 0, 9) },
    ]),
  );

  let evtId = 0;
  const cev = (type: string, data: unknown) => ({ type, data, id: `e${evtId++}`, timestamp: ts(evtId), parentId: null });
  mkdirSync(join(copilotDir, 'cfe'), { recursive: true });
  writeFileSync(
    join(copilotDir, 'cfe', 'workspace.yaml'),
    'id: cfe\ncwd: /tmp/cpfe\nbranch: main\nname: fedits\nuser_named: false\n',
  );
  writeFileSync(
    join(copilotDir, 'cfe', 'events.jsonl'),
    jsonl([
      cev('session.start', { sessionId: 'copilot-fe-1', context: { cwd: '/tmp/cpfe', branch: 'main' } }),
      cev('user.message', { content: 'edit both files' }),
      cev('assistant.message', {
        messageId: 'm1', model: 'gpt-5-mini', content: 'editing',
        toolRequests: [
          { toolCallId: 'c-ok', name: 'edit', arguments: { path: '/tmp/cpfe/ok.ts', old_str: 'a', new_str: 'b' } },
          { toolCallId: 'c-deny', name: 'edit', arguments: { path: '/tmp/cpfe/deny.ts', old_str: 'x', new_str: 'y' } },
        ],
      }),
      cev('tool.execution_complete', { toolCallId: 'c-ok', success: true, result: { content: 'File ok.ts updated.' } }),
      cev('permission.requested', { requestId: 'r1', permissionRequest: { kind: 'write', toolCallId: 'c-deny', fileName: '/tmp/cpfe/deny.ts' } }),
      cev('permission.completed', { requestId: 'r1', toolCallId: 'c-deny', result: { kind: 'denied-interactively-by-user' } }),
      cev('session.shutdown', { tokenDetails: { input: { tokenCount: 10 }, output: { tokenCount: 5 } } }),
    ]),
  );
}

let app: FastifyInstance;
let conn: DuckDBConnection;
let closeConnection: () => Promise<void>;
let reindex: () => Promise<unknown>;
let queryRows: (c: DuckDBConnection, sql: string) => Promise<Record<string, unknown>[]>;

beforeAll(async () => {
  writeFixtures();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  ({ reindex } = await import('../src/data/indexing/index.js'));
  const duckdb = await import('../src/db/duckdb.js');
  ({ closeConnection, queryRows } = duckdb);

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
  conn = await duckdb.getConnection();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = async (url: string) => app.inject({ method: 'GET', url });

describe('file_edits extraction', () => {
  it('indexes exec-wrapped Codex apply_patch with exact per-file LCS counts', async () => {
    const rows = await queryRows(
      conn,
      `SELECT file_path, tool_name, additions, deletions FROM file_edits
       WHERE session_id = 'codex-fe-1' AND NOT is_sidechain ORDER BY file_path`,
    );
    expect(
      rows.map((r) => [r.file_path, r.tool_name, Number(r.additions), Number(r.deletions)]),
    ).toEqual([
      ['/tmp/codexfe/notes.md', 'Write', 2, 0],
      ['/tmp/codexfe/single.ts', expect.stringMatching(/Edit/), 1, 1],
      ['/tmp/codexfe/src/app.ts', expect.stringMatching(/Edit/), 1, 1],
    ]);
  });

  it('keeps fork copies but elects only the original session canonical', async () => {
    const rows = await queryRows(
      conn,
      `SELECT session_id, file_path, edit_canonical FROM file_edits
       WHERE session_id IN ('sessOrig', 'sessFork') ORDER BY session_id, file_path`,
    );
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(Boolean(r.edit_canonical)).toBe(r.session_id === 'sessOrig');
    }
  });

  it('elects the original of a Codex edit over its codex fork and forked-subagent copies', async () => {
    const rows = await queryRows(
      conn,
      `SELECT session_id, is_sidechain, file_path, edit_canonical FROM file_edits
       WHERE file_path LIKE '/tmp/codexfe/%' ORDER BY file_path, session_id, is_sidechain`,
    );
    const canonical = rows
      .filter((r) => Boolean(r.edit_canonical))
      .map((r) => [r.file_path, r.session_id, Boolean(r.is_sidechain)]);
    expect(canonical).toEqual([
      ['/tmp/codexfe/fork-only.ts', 'codex-fe-0-fork', false],
      ['/tmp/codexfe/notes.md', 'codex-fe-1', false],
      ['/tmp/codexfe/single.ts', 'codex-fe-1', false],
      ['/tmp/codexfe/src/app.ts', 'codex-fe-1', false],
    ]);
    expect(rows.filter((r) => r.file_path === '/tmp/codexfe/single.ts')).toHaveLength(3);
  });

  it('keeps two Codex edits of one file apart when a provider reuses the call id', async () => {
    const rows = await queryRows(
      conn,
      `SELECT edit_canonical FROM file_edits WHERE session_id = 'codex-fe-reuse'`,
    );
    expect(rows.map((r) => Boolean(r.edit_canonical))).toEqual([true, true]);
  });

  it('records Junie full-file before/after as the exact diff, not whole-file counts', async () => {
    const rows = await queryRows(
      conn,
      `SELECT file_path, additions, deletions FROM file_edits
       WHERE session_id = 'session-260101-100000-fedits'`,
    );
    expect(rows.map((r) => [r.file_path, Number(r.additions), Number(r.deletions)])).toEqual([
      ['src/big.ts', 1, 1],
    ]);
  });

  it('excludes Copilot denied edits (only successful edits are canonical)', async () => {
    const rows = await queryRows(
      conn,
      `SELECT file_path FROM file_edits WHERE session_id = 'copilot-fe-1'`,
    );
    expect(rows.map((r) => r.file_path)).toEqual(['/tmp/cpfe/ok.ts']);
  });

  it('leaves tool_error_count NULL for Junie (no error signal in the format)', async () => {
    const rows = await queryRows(
      conn,
      `SELECT count(*) AS total, count(*) FILTER (WHERE tool_error_count IS NULL) AS nulls
       FROM events WHERE session_id = 'session-260101-100000-fedits'`,
    );
    expect(Number(rows[0]!.total)).toBeGreaterThan(0);
    expect(Number(rows[0]!.nulls)).toBe(Number(rows[0]!.total));
  });

  it('counts is_error tool_results for Claude (SQL) and Codex (TS) — never NULL', async () => {
    const claude = await queryRows(
      conn,
      `SELECT COALESCE(sum(tool_error_count), 0) AS errs,
              count(*) FILTER (WHERE tool_error_count IS NULL) AS nulls
       FROM events WHERE session_id = 'sessOrig'`,
    );
    expect(Number(claude[0]!.errs)).toBe(1);
    expect(Number(claude[0]!.nulls)).toBe(0);

    const codex = await queryRows(
      conn,
      `SELECT count(*) FILTER (WHERE tool_error_count IS NULL) AS nulls
       FROM events WHERE session_id = 'codex-fe-1'`,
    );
    expect(Number(codex[0]!.nulls)).toBe(0);
  });
});

describe('GET /api/analytics/impact', () => {
  it('counts forked edits once and groups by agent', async () => {
    const res = await get('/api/analytics/impact?groupBy=agent');
    if (res.statusCode !== 200) console.error('impact route error:', res.body);
    const body = res.json();
    const claude = body.rows.find((r: { key: string }) => r.key === 'claude-code');
    expect(claude).toMatchObject({ additions: 5, deletions: 1, edits: 2, filesTouched: 2, sessions: 1 });
    const codex = body.rows.find((r: { key: string }) => r.key === 'codex');
    expect(codex).toMatchObject({ additions: 7, deletions: 5, edits: 6, filesTouched: 5, sessions: 3 });
    expect(body.totals).toMatchObject({ additions: 14, deletions: 8, edits: 10, filesTouched: 9 });
  });

  it('filters by project and groups by file and day', async () => {
    const { projectIdFromCwd } = await import('../src/data/projects/id.js');
    const byFile = (
      await get(`/api/analytics/impact?groupBy=file&project=${projectIdFromCwd(CWD)}`)
    ).json();
    expect(byFile.rows.map((r: { key: string }) => r.key).sort()).toEqual([
      `${CWD}/notes.md`,
      `${CWD}/src/app.ts`,
    ]);

    const byDay = (await get('/api/analytics/impact?groupBy=day')).json();
    expect(byDay.rows).toHaveLength(1);
    expect(byDay.rows[0]).toMatchObject({ key: '2026-01-01', additions: 14, deletions: 8 });
  });
});

describe('incremental re-extraction', () => {
  it('replaces a changed session cleanly and re-elects after the original is deleted', async () => {
    const proj = join(projectsDir, 'enc-fedits');
    const extra = asst({
      uuid: 'a9', parentUuid: 'a5', sessionId: 'sessFork', timestamp: ts(9),
      blocks: [
        { type: 'tool_use', id: 'toolu_write9', name: 'Write', input: {
          file_path: `${CWD}/fresh.ts`, content: 'x',
        } },
      ],
    });
    writeFileSync(
      join(proj, 'sessFork.jsonl'),
      jsonl([...claudeLines('sessFork', 'sessOrig'), extra]),
    );
    await reindex();

    const fork = await queryRows(
      conn,
      `SELECT file_path, edit_canonical FROM file_edits WHERE session_id = 'sessFork' ORDER BY file_path`,
    );
    expect(fork).toHaveLength(3);
    expect(fork.filter((r) => Boolean(r.edit_canonical)).map((r) => r.file_path)).toEqual([
      `${CWD}/fresh.ts`,
    ]);

    rmSync(join(proj, 'sessOrig.jsonl'));
    await reindex();
    const after = await queryRows(
      conn,
      `SELECT session_id, count(*) FILTER (WHERE edit_canonical) AS canon
       FROM file_edits GROUP BY session_id ORDER BY session_id`,
    );
    expect(after.find((r) => r.session_id === 'sessOrig')).toBeUndefined();
    expect(Number(after.find((r) => r.session_id === 'sessFork')?.canon)).toBe(3);
  });
});

describe('Codex recorded file changes', () => {
  const at = (file: string): string => `/tmp/codexrec/${file}`;
  const update = (unified_diff: string, move_path: string | null = null) => ({ type: 'update', unified_diff, move_path });

  beforeAll(async () => {
    const changes = {
      [at('updated.ts')]: update('@@ -1,3 +1,4 @@\n ctx\n-old\n+new\n+more\n \n@@ -10,2 +11,1 @@ function f() {\n-gone\n tail\n'),
      [at('before.ts')]: update('@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n', at('moved.ts')),
      [at('renamed-from.ts')]: update('', at('renamed.ts')),
      [at('no-newline.ts')]: update('@@ -1 +1,2 @@\n-old\n\\ No newline at end of file\n+new\n+last\n\\ No newline at end of file\n'),
      [at('dashes.sql')]: update('@@ -1,2 +1,2 @@\n--- old comment\n+++ counter\n ctx\n'),
      [at('added.md')]: { type: 'add', content: 'one\n\nthree\n' },
      [at('deleted.md')]: { type: 'delete', content: 'one\ntwo\nthree\nfour\n' },
      [at('unknown.md')]: { type: 'touch', content: 'x\n' },
    };
    const item = (extra: Record<string, unknown>) => ({
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'FileChange', id: 'exec-0', status: 'completed', changes, ...extra } },
    });
    const records = [
      { type: 'session_meta', payload: { id: 'codex-rec', cwd: '/tmp/codexrec' } },
      { type: 'turn_context', payload: { model: 'gpt-5.4', cwd: '/tmp/codexrec' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch in a loop' }] } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_loop', input: 'for (const p of patches) text(await tools.apply_patch(p));' } },
      item({}),
      item({ id: 'exec-1', status: 'declined', changes: { [at('declined.md')]: { type: 'add', content: 'x\n' } } }),
      item({ id: 'exec-2', status: 'failed', changes: { [at('failed.md')]: { type: 'add', content: 'x\n' } } }),
      item({ id: 'exec-3', changes: undefined }),
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_loop', output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' } },
    ];
    writeFileSync(
      join(codexDir, '2026', '01', '01', 'rollout-2026-01-01T10-00-50-019db3da-f840-7142-a548-5bd30f5fe576.jsonl'),
      jsonl(records.map((r, i) => ({ timestamp: ts(50 + i), ...r }))),
    );
    await reindex();
  });

  it('indexes each completed change with the path it ends at and the line counts of its diff', async () => {
    const rows = await queryRows(
      conn,
      `SELECT file_path, additions, deletions, edit_canonical FROM file_edits WHERE session_id = 'codex-rec' ORDER BY file_path`,
    );
    expect(rows.map((r) => [r.file_path, Number(r.additions), Number(r.deletions), Boolean(r.edit_canonical)])).toEqual([
      [at('added.md'), 3, 0, true],
      [at('dashes.sql'), 1, 1, true],
      [at('deleted.md'), 0, 4, true],
      [at('moved.ts'), 1, 1, true],
      [at('no-newline.ts'), 2, 1, true],
      [at('renamed.ts'), 0, 0, true],
      [at('updated.ts'), 2, 2, true],
    ]);
  });
});
