import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import { buildChangeset, type FileChange, type SessionDetailResponse } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-codexpaths-'));
const codexDir = join(work, 'codex');

process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

type Rec = { type: string; payload: Record<string, unknown> };

const v7 = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;
const stamp = (sec: number): string => new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString();

const item = (payload: Record<string, unknown>): Rec => ({ type: 'response_item', payload });
const user = (text: string): Rec => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const meta = (id: string, cwd: string, extra: Record<string, unknown> = {}): Rec => ({
  type: 'session_meta',
  payload: { id, cwd, model_provider: 'openai', ...extra },
});
const turn = (turn_id: string, cwd: string): Rec[] => [
  { type: 'event_msg', payload: { type: 'task_started', turn_id } },
  { type: 'turn_context', payload: { turn_id, model: 'gpt-5.4', cwd } },
  user('change the files'),
];

const wrap = (...sections: string[]): string => ['*** Begin Patch', ...sections, '*** End Patch'].join('\n');
const change = (text: string): string => `@@\n-old ${text}\n+new ${text}`;
const update = (path: string, text = 'line'): string => `*** Update File: ${path}\n${change(text)}`;

const direct = (call_id: string, patch: string): Rec[] => [
  item({ type: 'custom_tool_call', name: 'apply_patch', call_id, input: patch }),
  item({ type: 'custom_tool_call_output', call_id, output: 'Done!' }),
];
const applied = (patch: string): string => `text(await tools.apply_patch(${JSON.stringify(patch)}));`;
const exec = (call_id: string, script: string, ...records: Rec[]): Rec[] => [
  item({ type: 'custom_tool_call', name: 'exec', call_id, input: script }),
  ...records,
  item({ type: 'custom_tool_call_output', call_id, output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' }),
];
const record = (id: string, path: string, text: string): Rec => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'FileChange', id, status: 'completed',
      changes: { [path]: { type: 'update', unified_diff: `@@ -1 +1 @@\n-old ${text}\n+new ${text}\n`, move_path: null } },
    },
  },
});
const LOOP = 'for (const patch of patches) text(await tools.apply_patch(patch));';

function save(id: string, records: Rec[], at = 0): void {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-2026-01-01T10-00-00-${id}.jsonl`), jsonl(records.map((r, i) => ({ timestamp: stamp(at + i), ...r }))));
}

let app: FastifyInstance;
let conn: DuckDBConnection;
let closeConnection: () => Promise<void>;
let queryRows: (c: DuckDBConnection, sql: string) => Promise<Record<string, unknown>[]>;

const APP = '/tmp/cxpaths/app';
const OTHER = '/tmp/cxpaths/other';

const bothWays = v7(100);
const beforeTurn = v7(110);
const moved = v7(120);
const windows = v7(130);
const forms = v7(140);
const environment = v7(150);
const colon = v7(160);
const original = v7(200);
const forkSame = v7(300);
const forkElsewhere = v7(400);

const WIN = 'C:\\work\\app';

save(bothWays, [
  meta(bothWays, APP),
  ...turn(v7(101), APP),
  ...direct('c_rel', wrap(update('src/a.ts', 'one'))),
  ...direct('c_full', wrap(update(`${APP}/src/a.ts`, 'two'))),
  ...exec('c_script_rel', applied(wrap(update('src/a.ts', 'three'))), record('exec-1', `${APP}/src/a.ts`, 'three')),
  ...exec('c_script_full', applied(wrap(update(`${APP}/src/a.ts`, 'four'))), record('exec-2', `${APP}/src/a.ts`, 'four')),
  ...exec('c_loop', LOOP, record('exec-3', `${APP}/src/a.ts`, 'five')),
]);

save(beforeTurn, [
  meta(beforeTurn, APP),
  ...direct('c_early', wrap(update('a.ts'))),
  ...turn(v7(111), OTHER),
  ...direct('c_later', wrap(update('a.ts'))),
]);

save(moved, [
  meta(moved, APP),
  ...turn(v7(121), APP),
  ...direct('c_first', wrap(update('a.ts', 'one'))),
  ...exec('c_first_script', applied(wrap(update('a.ts', 'two'))), record('exec-1', `${APP}/a.ts`, 'two')),
  ...turn(v7(122), OTHER),
  ...direct('c_second', wrap(update('a.ts', 'three'))),
  ...exec('c_second_script', applied(wrap(update('a.ts', 'four'))), record('exec-2', `${OTHER}/a.ts`, 'four')),
]);

save(windows, [
  meta(windows, WIN),
  ...turn(v7(131), WIN),
  ...direct('c_slash', wrap(update('src/a.ts', 'one'))),
  ...direct('c_backslash', wrap(update('src\\a.ts', 'two'))),
  ...direct('c_full_slash', wrap(update('C:/work/app/src/a.ts', 'three'))),
  ...direct('c_full_backslash', wrap(update(`${WIN}\\src\\a.ts`, 'four'))),
  ...exec('c_script', applied(wrap(update('src/a.ts', 'five'))), record('exec-1', `${WIN}\\src\\a.ts`, 'five')),
  ...exec('c_loop', LOOP, record('exec-2', `${WIN}\\src\\a.ts`, 'six')),
]);

save(forms, [
  meta(forms, APP),
  ...turn(v7(141), APP),
  ...direct('c_dot', wrap(update('./a.ts'))),
  ...direct('c_up', wrap(update('../lib/a.ts'))),
  ...direct('c_inner', wrap(update('src/../b.ts'))),
  ...direct('c_move', wrap(`*** Update File: old.ts\n*** Move to: ../lib/new.ts\n${change('line')}`)),
  ...direct('c_many', wrap('*** Add File: docs/made.md\n+made', '*** Delete File: gone.md', update('./c.ts'))),
  ...exec('c_script', applied(wrap(`*** Update File: old.ts\n*** Move to: ./moved.ts\n${change('line')}`))),
  ...direct('c_mention', wrap('*** Add File: notes.md\n+*** Environment ID: remote')),
]);

save(environment, [
  meta(environment, APP),
  ...turn(v7(151), APP),
  ...direct('c_env', wrap('*** Environment ID: remote-1', update('src/a.ts'), update('./b.ts'), update('/srv/app/c.ts'))),
  ...exec('c_env_script', applied(wrap('*** Environment ID: remote-1', update('src/d.ts')))),
  ...direct('c_plain', wrap(update('src/a.ts'))),
]);

save(colon, [
  meta(colon, APP),
  ...turn(v7(161), APP),
  ...direct('c_colon', wrap(update('a:b.ts', 'one'))),
  ...exec('c_loop', LOOP, record('exec-1', `${APP}/a:b.ts`, 'two')),
]);

const history = [
  meta(original, APP),
  ...turn(v7(201), APP),
  ...direct('c_copied', wrap(update('a.ts', 'one'))),
  ...exec('c_copied_script', applied(wrap(update('./b.ts', 'two')))),
];
save(original, history);
for (const [i, [id, cwd]] of ([[forkSame, APP], [forkElsewhere, OTHER]] as const).entries()) {
  save(
    id,
    [
      meta(id, cwd, { forked_from_id: original }),
      ...history,
      ...turn(v7(450 + i), cwd),
      ...direct(`c_own_${i}`, wrap(update('a.ts', `own ${i}`))),
    ],
    100 * (i + 1),
  );
}

beforeAll(async () => {
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const db = await import('../src/db/duckdb.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  closeConnection = db.closeConnection;
  queryRows = db.queryRows as typeof queryRows;

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
  conn = await db.getConnection();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

async function filesChanged(id: string): Promise<FileChange[]> {
  const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}` });
  expect(res.statusCode).toBe(200);
  const { thread, subagents } = res.json<SessionDetailResponse>();
  return buildChangeset(thread, subagents);
}

/** The path and the changed lines of each listed file. */
const listed = async (id: string): Promise<[string, string[]][]> =>
  (await filesChanged(id)).map((f) => [f.path, f.edits.map((e) => e.newText)]);

const indexed = async (id: string): Promise<[string, string][]> => {
  const rows = await queryRows(conn, `SELECT tool_use_id, file_path FROM file_edits WHERE session_id = '${id}' ORDER BY ts, tool_use_id`);
  return rows.map((r) => [String(r.tool_use_id), String(r.file_path)]);
};

describe('paths of Codex patches', () => {
  it('lists a file once when patches name it by a relative and by a full path and a script records it', async () => {
    const file = `${APP}/src/a.ts`;
    expect(await listed(bothWays)).toEqual([[file, ['new one', 'new two', 'new three', 'new four', 'new five']]]);
    expect(await indexed(bothWays)).toEqual(
      ['c_rel', 'c_full', 'c_script_rel', 'c_script_full', 'c_loop#0'].map((id) => [id, file]),
    );
  });

  it('uses the folder of the session before the first turn names one', async () => {
    const expected = [['c_early', `${APP}/a.ts`], ['c_later', `${OTHER}/a.ts`]];
    expect(await indexed(beforeTurn)).toEqual(expected);
    expect((await filesChanged(beforeTurn)).map((f) => f.path)).toEqual(expected.map(([, path]) => path));
  });

  it('lists two files when the folder changed between patches with the same relative path', async () => {
    expect(await listed(moved)).toEqual([
      [`${APP}/a.ts`, ['new one', 'new two']],
      [`${OTHER}/a.ts`, ['new three', 'new four']],
    ]);
    expect(await indexed(moved)).toEqual([
      ['c_first', `${APP}/a.ts`],
      ['c_first_script', `${APP}/a.ts`],
      ['c_second', `${OTHER}/a.ts`],
      ['c_second_script', `${OTHER}/a.ts`],
    ]);
  });

  it('lists a file of a Windows session once, whichever separator a patch uses', async () => {
    const file = 'C:\\work\\app\\src\\a.ts';
    expect(await listed(windows)).toEqual([[file, ['new one', 'new two', 'new three', 'new four', 'new five', 'new six']]]);
    expect(new Set((await indexed(windows)).map(([, path]) => path))).toEqual(new Set([file]));
  });

  it('does not take a file name with a colon for a Windows drive when the folder is a POSIX one', async () => {
    expect(await listed(colon)).toEqual([[`${APP}/a:b.ts`, ['new one', 'new two']]]);
  });

  it('resolves dot segments, move targets, and added and deleted files', async () => {
    const expected = [
      ['c_dot', `${APP}/a.ts`],
      ['c_up', '/tmp/cxpaths/lib/a.ts'],
      ['c_inner', `${APP}/b.ts`],
      ['c_move', '/tmp/cxpaths/lib/new.ts'],
      ['c_many#0', `${APP}/docs/made.md`],
      ['c_many#1', `${APP}/gone.md`],
      ['c_many#2', `${APP}/c.ts`],
      ['c_script', `${APP}/moved.ts`],
      ['c_mention', `${APP}/notes.md`],
    ];
    expect(await indexed(forms)).toEqual(expected);
    expect((await filesChanged(forms)).map((f) => f.path)).toEqual(expected.map(([, path]) => path));
  });

  it('keeps the paths of a patch for a named environment as written', async () => {
    const expected = [
      ['c_env#0', 'src/a.ts'],
      ['c_env#1', './b.ts'],
      ['c_env#2', '/srv/app/c.ts'],
      ['c_env_script', 'src/d.ts'],
      ['c_plain', `${APP}/src/a.ts`],
    ];
    expect(await indexed(environment)).toEqual(expected);
    expect((await filesChanged(environment)).map((f) => f.path)).toEqual(expected.map(([, path]) => path));
  });
});

describe('relative patches copied into a fork', () => {
  const editsOf = async (callId: string): Promise<unknown[]> => {
    const rows = await queryRows(
      conn,
      `SELECT session_id, file_path, edit_canonical FROM file_edits WHERE tool_use_id = '${callId}' ORDER BY session_id`,
    );
    return rows.map((r) => [r.session_id, r.file_path, Boolean(r.edit_canonical)]);
  };

  it.each([['c_copied', `${APP}/a.ts`], ['c_copied_script', `${APP}/b.ts`]])(
    'gives the copies the path of the original and counts the edit once (%s)',
    async (callId, path) => {
      expect(await editsOf(callId)).toEqual([
        [original, path, true],
        [forkSame, path, false],
        [forkElsewhere, path, false],
      ]);
    },
  );

  it('puts the own edit of a fork in the folder of its own turn', async () => {
    expect(await editsOf('c_own_0')).toEqual([[forkSame, `${APP}/a.ts`, true]]);
    expect(await editsOf('c_own_1')).toEqual([[forkElsewhere, `${OTHER}/a.ts`, true]]);
    expect(await listed(forkSame)).toEqual([
      [`${APP}/a.ts`, ['new one', 'new own 0']],
      [`${APP}/b.ts`, ['new two']],
    ]);
    expect(await listed(forkElsewhere)).toEqual([
      [`${APP}/a.ts`, ['new one']],
      [`${APP}/b.ts`, ['new two']],
      [`${OTHER}/a.ts`, ['new own 1']],
    ]);
  });
});
