import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import type {
  ImpactResponse, SessionDetailResponse, SessionPageResponse, SubagentThreadsResponse, ThreadItem,
} from '@claudescope/shared';
import { buildChangeset } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-codexforks-'));
const codexDir = join(work, 'codex');

process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

type Rec = { type: string; payload: Record<string, unknown> };
interface Thread {
  id: string;
  at: number;
  cwd: string;
  history: Rec[];
  total: { input: number; cached: number; output: number };
}

const v7 = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;
const v4 = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const stamp = (sec: number): string => new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString();

const item = (payload: Record<string, unknown>): Rec => ({ type: 'response_item', payload });
const user = (text: string): Rec => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const reply = (text: string): Rec => item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const shell = (call_id: string): Rec => item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id });
const shellOut = (call_id: string, exit: number): Rec =>
  item({ type: 'function_call_output', call_id, output: `Chunk ID: a1\nWall time: 0.1 seconds\nProcess exited with code ${exit}\nOutput:\nx` });
const patch = (call_id: string, file: string, text = 'b'): Rec =>
  item({ type: 'custom_tool_call', name: 'apply_patch', call_id, input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+${text}\n*** End Patch` });
const patchOut = (call_id: string): Rec => item({ type: 'custom_tool_call_output', call_id, output: 'Done!' });
const turnStart = (turn_id: string, cwd: string): Rec[] => [
  { type: 'event_msg', payload: { type: 'task_started', turn_id } },
  { type: 'turn_context', payload: { turn_id, model: 'gpt-5.4', cwd } },
];

const tokens = (...sizes: number[]): number => sizes.reduce((acc, k) => acc + 1010 * k, 0);
const cost = (...sizes: number[]): number =>
  sizes.reduce((acc, k) => acc + (900 * k * 2.5 + 100 * k * 0.25 + 10 * k * 15) / 1e6, 0);

const usagePayload = (u: Thread['total']) => ({
  input_tokens: u.input,
  cached_input_tokens: u.cached,
  output_tokens: u.output,
  total_tokens: u.input + u.output,
});

function billed(t: Thread, size: number): Rec {
  const last = { input: 1000 * size, cached: 100 * size, output: 10 * size };
  t.total = {
    input: t.total.input + last.input,
    cached: t.total.cached + last.cached,
    output: t.total.output + last.output,
  };
  return {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usagePayload(t.total), last_token_usage: usagePayload(last) } },
  };
}

const meta = (id: string, cwd: string, extra: Record<string, unknown> = {}): Rec => ({
  type: 'session_meta',
  payload: { id, cwd, model_provider: 'openai', ...extra },
});

function thread(id: string, at: number, cwd: string): Thread {
  return { id, at, cwd, history: [meta(id, cwd)], total: { input: 0, cached: 0, output: 0 } };
}

const own = new Map<Thread, Rec[]>();
function add(t: Thread, ...records: Rec[]): void {
  own.set(t, [...(own.get(t) ?? []), ...records]);
}

function fork(parent: Thread, id: string, at: number, extra: Record<string, unknown> = {}): Thread {
  return {
    id,
    at,
    cwd: parent.cwd,
    history: [meta(id, parent.cwd, { forked_from_id: parent.id, ...extra }), ...parent.history, ...(own.get(parent) ?? [])],
    total: { ...parent.total },
  };
}

// The leading prefix sets the path order: a lower one sorts first.
function save(t: Thread, prefix: string): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${prefix}-${t.id}.jsonl`);
  writeFileSync(
    path,
    jsonl([
      ...t.history.map((r) => ({ timestamp: stamp(t.at), ...r })),
      ...(own.get(t) ?? []).map((r, i) => ({ timestamp: stamp(t.at + 1 + i), ...r })),
    ]),
  );
  return path;
}

const MAIN_CWD = '/tmp/cxfork-main';
const EDITED = `${MAIN_CWD}/app.ts`;
const root = thread(v7(100), 0, MAIN_CWD);
add(
  root,
  ...turnStart(v7(110), MAIN_CWD),
  user('first question'),
  shell('call_ok'), billed(root, 1), shellOut('call_ok', 0),
  shell('call_bad'), billed(root, 2), shellOut('call_bad', 1),
  patch('call_edit', EDITED), billed(root, 3), patchOut('call_edit'),
  reply('first answer'), billed(root, 4),
  ...turnStart(v7(120), MAIN_CWD),
  user('second question'),
  reply('second answer'), billed(root, 5),
);
const child = fork(root, v7(200), 100);
add(
  child,
  ...turnStart(v7(210), MAIN_CWD),
  user('fork question'),
  shell('call_fork'), billed(child, 6), shellOut('call_fork', 1),
  reply('fork answer'), billed(child, 7),
);
const grandchild = fork(child, v7(300), 200);
add(grandchild, ...turnStart(v7(310), MAIN_CWD), user('deep question'), reply('deep answer'), billed(grandchild, 8));

const SUB_CWD = '/tmp/cxfork-sub';
const spawner = thread(v7(400), 0, SUB_CWD);
add(
  spawner,
  ...turnStart(v7(410), SUB_CWD),
  user('delegate this'),
  shell('call_sub'), billed(spawner, 1), shellOut('call_sub', 1),
  reply('spawner answer'), billed(spawner, 2),
);
const subagent = fork(spawner, v7(450), 100, {
  thread_source: 'subagent',
  source: { subagent: { thread_spawn: { parent_thread_id: spawner.id, depth: 1, agent_role: 'worker' } } },
});
add(subagent, ...turnStart(v7(460), SUB_CWD), reply('subagent answer'), billed(subagent, 3));

// Each subagent is forked while its parent runs the call that spawns it.
const TEAM_CWD = '/tmp/cxfork-team';
const spawn = (call_id: string, message: string): Rec =>
  item({ type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'worker', message }), call_id });
const spawnOut = (call_id: string, agent: Thread): Rec =>
  item({ type: 'function_call_output', call_id, output: JSON.stringify({ agent_id: agent.id }) });
const spawnedBy = (parent: Thread): Record<string, unknown> => ({
  thread_source: 'subagent',
  source: { subagent: { thread_spawn: { parent_thread_id: parent.id, depth: 1, agent_role: 'worker' } } },
});
const SHARED = `${TEAM_CWD}/shared.ts`;
const FORKED = `${TEAM_CWD}/forked.ts`;
const lead = thread(v7(1300), 0, TEAM_CWD);
add(
  lead,
  ...turnStart(v7(1310), TEAM_CWD),
  user('lead question'),
  shell('call_lead'), patch('call_lead_edit', SHARED, 'lead'), billed(lead, 1), shellOut('call_lead', 0), patchOut('call_lead_edit'),
  spawn('call_forked', 'forked work'), billed(lead, 2),
);
const forkedRun = fork(lead, v7(1350), 100, spawnedBy(lead));
add(
  forkedRun,
  ...turnStart(v7(1360), TEAM_CWD),
  shell('call_forked_own'), patch('call_forked_shared', SHARED, 'forked'), patch('call_forked_file', FORKED, 'forked'), billed(forkedRun, 3),
  shellOut('call_forked_own', 0), patchOut('call_forked_shared'), patchOut('call_forked_file'),
  spawn('call_nested', 'nested work'), billed(forkedRun, 4),
);
const nestedRun = fork(forkedRun, v7(1370), 200, spawnedBy(forkedRun));
add(nestedRun, ...turnStart(v7(1380), TEAM_CWD), shell('call_nested_own'), billed(nestedRun, 5), shellOut('call_nested_own', 0));
add(forkedRun, spawnOut('call_nested', nestedRun), reply('forked answer'), billed(forkedRun, 6));
const plainRun: Thread = { ...thread(v7(1390), 300, TEAM_CWD), history: [meta(v7(1390), TEAM_CWD, spawnedBy(lead))] };
add(
  plainRun,
  ...turnStart(v7(1391), TEAM_CWD),
  user('plain work'),
  shell('call_plain_own'), billed(plainRun, 7), shellOut('call_plain_own', 0),
  reply('plain answer'), billed(plainRun, 8),
);
add(
  lead,
  spawnOut('call_forked', forkedRun),
  spawn('call_plain', 'plain work'), billed(lead, 9), spawnOut('call_plain', plainRun),
  reply('lead answer'), billed(lead, 10),
);

// The rollout of the run between the lead and the nested runs is deleted after it was indexed.
const GAP_CWD = '/tmp/cxfork-gap';
const GAP_SHARED = `${GAP_CWD}/shared.ts`;
const GAP_LOST = `${GAP_CWD}/lost.ts`;
const GAP_OWN = `${GAP_CWD}/own.ts`;
const gapLead = thread(v7(1400), 0, GAP_CWD);
add(
  gapLead,
  ...turnStart(v7(1410), GAP_CWD),
  user('gap question'),
  patch('call_gap_lead', GAP_SHARED, 'lead'), billed(gapLead, 1), patchOut('call_gap_lead'),
  spawn('call_gap_lost', 'lost work'), billed(gapLead, 2),
);
const lostRun = fork(gapLead, v7(1450), 100, spawnedBy(gapLead));
add(
  lostRun,
  ...turnStart(v7(1460), GAP_CWD),
  patch('call_lost_shared', GAP_SHARED, 'lost'), patch('call_lost_file', GAP_LOST, 'lost'), billed(lostRun, 3),
  patchOut('call_lost_shared'), patchOut('call_lost_file'),
  spawn('call_gap_nested', 'nested work'), billed(lostRun, 4),
);
const gapRuns = [1470, 1480].map((n, i) => {
  const t = fork(lostRun, v7(n), 200 + 100 * i, spawnedBy(lostRun));
  add(t, ...turnStart(v7(n + 1), GAP_CWD), reply('nested answer'), billed(t, 5));
  return t;
});
add(gapRuns[1]!, patch('call_gap_own', GAP_OWN, 'own'), billed(gapRuns[1]!, 6), patchOut('call_gap_own'));
add(gapLead, spawnOut('call_gap_lost', lostRun), reply('gap answer'), billed(gapLead, 7));

// Two runs forked from a lead whose rollout is missing, and one nested in the first of them.
function leaderless(n: number, cwd: string) {
  const files = { shared: `${cwd}/shared.ts`, nested: `${cwd}/nested.ts`, second: `${cwd}/second.ts` };
  const lead = thread(v7(n), 0, cwd);
  add(
    lead,
    ...turnStart(v7(n + 10), cwd),
    user('leaderless question'),
    patch('call_by_lead', files.shared, 'lead'), billed(lead, 1), patchOut('call_by_lead'),
  );
  const run = (parent: Thread, id: number, at: number, call: string, file: string, text: string): Thread => {
    const t = fork(parent, v7(id), at, spawnedBy(parent));
    add(t, ...turnStart(v7(id + 1), cwd), patch(call, file, text), billed(t, 2), patchOut(call));
    return t;
  };
  const first = run(lead, n + 20, 100, 'call_by_first', files.shared, 'first');
  const nested = run(first, n + 30, 200, 'call_by_nested', files.nested, 'nested');
  const second = run(lead, n + 40, 300, 'call_by_second', files.second, 'second');
  return { lead, files, cwd, runs: [first, nested, second] };
}
const neverThere = leaderless(1500, '/tmp/cxfork-never-there');
const removed = leaderless(1600, '/tmp/cxfork-removed');

const missing = thread(v7(500), 0, '/tmp/cxfork-orphan');
add(
  missing,
  ...turnStart(v7(510), missing.cwd),
  user('lost question'),
  shell('call_lost'), billed(missing, 1), shellOut('call_lost', 0),
  reply('lost answer'), billed(missing, 2),
);
const orphans = [600, 620].map((n, i) => {
  const t = fork(missing, v7(n), 100 * (i + 1));
  add(t, ...turnStart(v7(n + 1), t.cwd), user('orphan question'), reply('orphan answer'), billed(t, 10));
  return t;
});

const pending = thread(v7(700), 0, '/tmp/cxfork-boundary');
add(
  pending,
  ...turnStart(v7(710), pending.cwd),
  user('answered'), reply('parent answer'), billed(pending, 1),
  ...turnStart(v7(720), pending.cwd),
  user('unanswered parent question'),
);
const boundary = fork(pending, v7(800), 100);
add(boundary, ...turnStart(v7(810), pending.cwd), user('own question'), reply('own answer'), billed(boundary, 2));

// Forked while a call is running: the copy has the call but not its usage record.
const running = thread(v7(850), 0, '/tmp/cxfork-midturn');
add(running, ...turnStart(v7(851), running.cwd), user('edit it'), patch('call_mid', `${running.cwd}/mid.ts`));
const midTurn = fork(running, v7(860), 100);
add(midTurn, ...turnStart(v7(861), running.cwd), user('own mid question'), reply('own mid answer'), billed(midTurn, 2));
add(running, billed(running, 1), patchOut('call_mid'));

const SCRIPT_CWD = '/tmp/cxfork-scripts';
const script = (call_id: string, input: string): Rec => item({ type: 'custom_tool_call', name: 'exec', call_id, input });
const scriptOut = (call_id: string): Rec =>
  item({ type: 'custom_tool_call_output', call_id, output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' });
const applied = (file: string): string =>
  `text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: ${SCRIPT_CWD}/${file}\n@@\n-a\n+b\n*** End Patch`)}))`;
const recorded = (id: string, file: string): Rec => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'FileChange', id, status: 'completed',
      changes: { [`${SCRIPT_CWD}/${file}`]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: null } },
    },
  },
});
const scripted = thread(v7(870), 0, SCRIPT_CWD);
add(
  scripted,
  ...turnStart(v7(871), SCRIPT_CWD),
  user('edit with scripts'),
  script('call_static', applied('static.ts')), recorded('exec-1', 'static.ts'), scriptOut('call_static'), billed(scripted, 1),
  script('call_both', `${applied('first.ts')}; ${applied('second.ts')};`),
  recorded('exec-2', 'first.ts'), recorded('exec-3', 'second.ts'),
);
// Forked before the second script ended, so this copy has its call and records but no output.
const scriptsCut = fork(scripted, v7(876), 100);
add(scripted, scriptOut('call_both'), billed(scripted, 2));
const scriptsWithRecords = fork(scripted, v7(880), 200);
const scriptsWithoutRecords = fork(scripted, v7(885), 300);
scriptsWithoutRecords.history = scriptsWithoutRecords.history.filter((r) => r.payload.type !== 'item_completed');
for (const [i, t] of [scriptsCut, scriptsWithRecords, scriptsWithoutRecords].entries()) {
  const own = `own-${i}.ts`;
  add(
    t, ...turnStart(v7(890 + i), SCRIPT_CWD), user('now the fork'),
    script('call_own', `${applied(own)}; text("done");`), recorded(`exec-own-${i}`, own), scriptOut('call_own'), billed(t, 3),
  );
}

const staticRunning = thread(v7(893), 0, SCRIPT_CWD);
add(
  staticRunning,
  ...turnStart(v7(894), SCRIPT_CWD), user('edit one file'),
  script('call_cut', applied('cut-static.ts')), recorded('exec-4', 'cut-static.ts'),
);
const staticCut = fork(staticRunning, v7(895), 100);
add(staticCut, ...turnStart(v7(896), SCRIPT_CWD), user('go on'), reply('done'), billed(staticCut, 2));
add(staticRunning, scriptOut('call_cut'), billed(staticRunning, 1));

const COMMAND_CWD = '/tmp/cxfork-commands';
const printed = (command: string): string => `const r = await tools.exec_command({cmd:${JSON.stringify(command)}}); text(r.output);`;
const LOOP = 'for (const c of commands) text(await tools.exec_command({cmd:c}));';
const ran = (id: string, command: string, exit_code: number): Rec => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'CommandExecution', id, process_id: id.replace(/\D/g, ''), command: ['/bin/zsh', '-lc', command], source: 'unified_exec_startup',
      status: exit_code === 0 ? 'completed' : 'failed', aggregated_output: 'x', exit_code,
    },
  },
});
const commanding = thread(v7(1700), 0, COMMAND_CWD);
add(
  commanding,
  ...turnStart(v7(1701), COMMAND_CWD),
  user('run commands'),
  script('call_one', printed('make')), ran('exec-11', 'make', 2), scriptOut('call_one'), billed(commanding, 1),
  script('call_loop', LOOP), ran('exec-12', 'ls', 0), ran('exec-13', 'false', 1), scriptOut('call_loop'), billed(commanding, 2),
);
const commandsWithRecords = fork(commanding, v7(1710), 100);
const commandsWithoutRecords = fork(commanding, v7(1720), 200);
commandsWithoutRecords.history = commandsWithoutRecords.history.filter((r) => r.payload.type !== 'item_completed');
for (const [i, t] of [commandsWithRecords, commandsWithoutRecords].entries()) {
  add(
    t, ...turnStart(v7(1730 + i), COMMAND_CWD), user('again in the fork'),
    script('call_own_loop', LOOP), ran(`exec-2${i}`, 'make', 2), scriptOut('call_own_loop'), billed(t, 3),
    script('call_own', printed('make')), ran(`exec-3${i}`, 'make', 2), scriptOut('call_own'), billed(t, 4),
  );
}

const long = thread(v7(900), 0, '/tmp/cxfork-compact');
add(long, ...turnStart(v7(910), long.cwd), user('long question'), reply('long answer'), billed(long, 1));
const compacting = fork(long, v7(1000), 100);
add(
  compacting,
  ...turnStart(v7(1010), long.cwd),
  billed(compacting, 2),
  { type: 'compacted', payload: { message: 'summary' } },
  user('question after compaction'), reply('answer after compaction'), billed(compacting, 3),
);

const legacy = thread(v4(1), 0, '/tmp/cxfork-legacy');
add(legacy, ...turnStart(v4(2), legacy.cwd), user('legacy question'), shell('call_v4'), billed(legacy, 1), shellOut('call_v4', 0));
const legacyFork = fork(legacy, v4(3), 100);
add(legacyFork, ...turnStart(v4(4), legacy.cwd), user('legacy fork question'), reply('legacy fork answer'), billed(legacyFork, 2));

const unrelated = [1100, 1200].map((n) => {
  const t = thread(v7(n), n, '/tmp/cxfork-unrelated');
  add(t, ...turnStart('1', t.cwd), user('hello'), reply('hi'), billed(t, 1));
  return t;
});

let app: FastifyInstance;
let conn: DuckDBConnection;
let closeConnection: () => Promise<void>;
let reindex: () => Promise<unknown>;
let queryRows: (c: DuckDBConnection, sql: string) => Promise<Record<string, unknown>[]>;
let projectIdFromCwd: (cwd: string) => string;

beforeAll(async () => {
  save(root, '9');
  save(child, '5');
  save(grandchild, '1');
  save(spawner, '9');
  save(subagent, '1');
  save(lead, '9');
  for (const t of [forkedRun, nestedRun, plainRun]) save(t, '1');
  save(gapLead, '9');
  const lostPath = save(lostRun, '1');
  for (const t of gapRuns) save(t, '1');
  const removedPath = save(removed.lead, '9');
  // The nested run comes first, so its copies are read before the run that made the edit.
  for (const { runs } of [neverThere, removed]) for (const [i, t] of runs.entries()) save(t, i === 1 ? '0' : '1');
  for (const t of [...orphans, boundary, midTurn, compacting, legacyFork]) save(t, '1');
  for (const t of [scriptsCut, scriptsWithRecords, scriptsWithoutRecords, staticCut]) save(t, '1');
  for (const t of [commandsWithRecords, commandsWithoutRecords]) save(t, '1');
  for (const t of [pending, running, scripted, commanding, staticRunning, long, legacy, ...unrelated]) save(t, '9');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const db = await import('../src/db/duckdb.js');
  ({ reindex } = await import('../src/data/indexing/index.js'));
  ({ projectIdFromCwd } = await import('../src/data/projects/id.js'));
  closeConnection = db.closeConnection;
  queryRows = db.queryRows as typeof queryRows;

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  rmSync(lostPath);
  rmSync(removedPath);
  await reindex();
  await app.ready();
  conn = await db.getConnection();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();

interface Counts {
  id: string;
  totalTokens: number;
  totalCostUsd: number;
  toolCallCount: number;
}
async function counts(t: Thread): Promise<Counts> {
  const all = (await get('/api/sessions?limit=500')) as Counts[];
  return all.find((s) => s.id === t.id)!;
}

const events = (t: Thread, where = 'TRUE') =>
  queryRows(
    conn,
    `SELECT text_content AS text, is_sidechain, usage_canonical, forked_from_session_id AS origin
     FROM events WHERE session_id = '${t.id}' AND ${where} ORDER BY is_sidechain, ts, uuid`,
  );

describe('codex fork and fork of a fork', () => {
  it('credits copied usage, cost and tool calls to the oldest thread, whose file sorts last', async () => {
    const [a, b, c] = [await counts(root), await counts(child), await counts(grandchild)];
    expect([a.totalTokens, b.totalTokens, c.totalTokens]).toEqual([tokens(1, 2, 3, 4, 5), tokens(6, 7), tokens(8)]);
    expect([a.toolCallCount, b.toolCallCount, c.toolCallCount]).toEqual([3, 1, 0]);
    expect(a.totalCostUsd).toBeCloseTo(cost(1, 2, 3, 4, 5), 10);
    expect(b.totalCostUsd).toBeCloseTo(cost(6, 7), 10);
    expect(c.totalCostUsd).toBeCloseTo(cost(8), 10);
  });

  it('counts responses, tool calls and tool errors once on every analytics route', async () => {
    const q = `?project=${projectIdFromCwd(MAIN_CWD)}`;
    const codex = (rows: { connectorId: string }[]) => rows.find((r) => r.connectorId === 'codex');

    const { totals } = await get(`/api/analytics${q}`);
    expect(totals).toMatchObject({ totalTokens: tokens(1, 2, 3, 4, 5, 6, 7, 8), messageCount: 8 });
    expect(codex((await get(`/api/analytics/agents${q}`)).rows)).toMatchObject({ responses: 8, toolCalls: 4, toolErrors: 2 });
    expect(codex((await get(`/api/analytics/errors${q}`)).rows)).toMatchObject({ toolCalls: 4, toolErrors: 2 });

    const tools = (await get(`/api/analytics/tools${q}`)).rows as { count: number }[];
    expect(tools.reduce((acc, r) => acc + r.count, 0)).toBe(4);

    const perSession = (await get(`/api/analytics/sessions${q}`)).rows as { sessionId: string; responses: number }[];
    const responses = new Map(perSession.map((r) => [r.sessionId, r.responses]));
    expect([root, child, grandchild].map((t) => responses.get(t.id))).toEqual([5, 2, 1]);
  });

  it('elects the original edit when the copies also carry usage and turn ids', async () => {
    const rows = await queryRows(conn, `SELECT session_id, edit_canonical FROM file_edits WHERE file_path = '${EDITED}'`);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.edit_canonical).map((r) => r.session_id)).toEqual([root.id]);
  });
});

describe('forks of a thread that edits files with scripts', () => {
  const editsOf = async (file: string) => {
    const rows = await queryRows(
      conn,
      `SELECT session_id, edit_canonical FROM file_edits WHERE file_path = '${SCRIPT_CWD}/${file}' ORDER BY session_id`,
    );
    return rows.map((r) => [r.session_id, Boolean(r.edit_canonical)]);
  };

  it('counts a static patch once, whether or not its copies have the record', async () => {
    expect(await editsOf('static.ts')).toEqual([
      [scripted.id, true],
      [scriptsCut.id, false],
      [scriptsWithRecords.id, false],
      [scriptsWithoutRecords.id, false],
    ]);
  });

  it.each(['first.ts', 'second.ts'])('counts a recorded edit of a script with two calls once (%s)', async (file) => {
    expect(await editsOf(file)).toEqual([
      [scripted.id, true],
      [scriptsCut.id, false],
      [scriptsWithRecords.id, false],
    ]);
  });

  it('counts a static patch once when a fork was cut before its output', async () => {
    expect(await editsOf('cut-static.ts')).toEqual([
      [staticRunning.id, true],
      [staticCut.id, false],
    ]);
  });

  it('counts the own edit of each fork', async () => {
    for (const [i, t] of [scriptsCut, scriptsWithRecords, scriptsWithoutRecords].entries()) {
      expect(await editsOf(`own-${i}.ts`)).toEqual([[t.id, true]]);
    }
  });
});

describe('forks of a thread that runs commands with scripts', () => {
  interface Tool { kind: string; id: string; result?: { isError: boolean } }
  const failedCalls = async (t: Thread): Promise<string[]> => {
    const { thread: turns } = (await get(`/api/sessions/${t.id}`)) as { thread: { blocks: Tool[] }[] };
    return turns.flatMap((turn) => turn.blocks.filter((b) => b.kind === 'tool' && b.result?.isError).map((b) => b.id));
  };

  it('counts copied commands and their errors once, whether or not the copies have the records', async () => {
    const all = [await counts(commanding), await counts(commandsWithRecords), await counts(commandsWithoutRecords)];
    expect(all.map((s) => s.toolCallCount)).toEqual([4, 3, 3]);
    const { rows } = await get(`/api/analytics/agents?project=${projectIdFromCwd(COMMAND_CWD)}`);
    expect(rows).toEqual([expect.objectContaining({ connectorId: 'codex', toolCalls: 10, toolErrors: 6 })]);
  });

  it('gives the record of an own command to the own call, not to a copied call with the same command', async () => {
    const ownErrors = ['call_own_loop#0', 'call_own'];
    expect(await failedCalls(commanding)).toEqual(['call_one', 'call_loop#1']);
    expect(await failedCalls(commandsWithRecords)).toEqual(['call_one', 'call_loop#1', ...ownErrors]);
    expect(await failedCalls(commandsWithoutRecords)).toEqual(ownErrors);
  });
});

describe('forked-context subagent', () => {
  it('counts the replayed parent records once inside the root session', async () => {
    expect(await counts(spawner)).toMatchObject({ totalTokens: tokens(1, 2, 3), toolCallCount: 1 });
    expect(await counts(subagent)).toBeUndefined();
    const { rows } = await get(`/api/analytics/agents?project=${projectIdFromCwd(SUB_CWD)}`);
    expect(rows).toEqual([expect.objectContaining({ connectorId: 'codex', responses: 3, toolCalls: 1, toolErrors: 1 })]);
  });

  it('keeps its first reply apart from the copied reply before it', async () => {
    const rows = await events(spawner, `is_sidechain AND text_content != '' AND type = 'assistant'`);
    expect(rows.map((r) => [r.text, r.origin, r.usage_canonical])).toEqual([
      ['spawner answer', spawner.id, false],
      ['subagent answer', null, true],
    ]);
  });
});

describe('counts of a subagent run', () => {
  const load = (query: string): Promise<SessionDetailResponse> => get(`/api/sessions/${lead.id}${query}`);
  const toolCalls = (items: ThreadItem[]): number => items.flatMap((t) => t.blocks).filter((b) => b.kind === 'tool').length;

  it.each([['full answer', ''], ['page with summaries', '?subagents=summary']])(
    'leaves out what a forked run copied, in the %s',
    async (_name, query) => {
      const { meta: session, thread: main, subagents } = await load(query);
      const byId = new Map(subagents.map((r) => [r.agentId, [r.messageCount, r.toolCallCount, r.totalTokens]]));
      expect(Object.fromEntries(byId)).toEqual({
        [forkedRun.id]: [3, 4, tokens(3, 4, 6)],
        [nestedRun.id]: [1, 1, tokens(5)],
        [plainRun.id]: [3, 1, tokens(7, 8)],
      });
      expect(session).toMatchObject({ toolCallCount: 10, totalTokens: tokens(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) });
      expect(toolCalls(main) + subagents.reduce((n, r) => n + r.toolCallCount, 0)).toBe(session.toolCallCount);
    },
  );

  it('still shows the copied turns in the thread of a forked run', async () => {
    const { subagents } = await load('');
    const shown = subagents.find((r) => r.agentId === nestedRun.id)!.thread;
    expect(shown[0]!.blocks).toEqual([expect.objectContaining({ kind: 'text', text: 'lead question' })]);
    expect(toolCalls(shown)).toBe(8);
  });
});

describe('files changed by a session with forked runs', () => {
  const fullAnswer = async (t: Thread) => {
    const { thread: main, subagents } = (await get(`/api/sessions/${t.id}`)) as SessionDetailResponse;
    return buildChangeset(main, subagents);
  };
  const pageOf = (t: Thread): Promise<SessionPageResponse> => get(`/api/sessions/${t.id}?images=url&subagents=summary`);
  const webPage = async (t: Thread) => {
    const { thread: main, subagents } = await pageOf(t);
    // The page loads only the runs that name edited files.
    const ids = subagents.filter((r) => r.editedFiles).map((r) => r.agentId);
    const { runs } = (await get(`/api/sessions/${t.id}/subagents?ids=${ids}`)) as SubagentThreadsResponse;
    const threads = new Map(runs.map((r) => [r.agentId, r.thread]));
    return buildChangeset(main, subagents.map((r) => ({ ...r, thread: threads.get(r.agentId) ?? [] })));
  };
  const ways = [['full answer', fullAnswer], ['web page', webPage]] as const;

  it.each(ways)('lists each edit once, and the own edits of a run, in the %s', async (_name, changesOf) => {
    expect((await changesOf(lead)).map((c) => [c.path, c.edits])).toEqual([
      [SHARED, [{ oldText: 'a', newText: 'lead' }, { oldText: 'a', newText: 'forked' }]],
      [FORKED, [{ oldText: 'a', newText: 'forked' }]],
    ]);
  });

  it.each(ways)('lists an edit once when only copies of it are left, in the %s', async (_name, changesOf) => {
    const { subagents } = await pageOf(gapLead);
    expect(subagents.map((r) => r.agentId).sort()).toEqual(gapRuns.map((t) => t.id));
    expect((await changesOf(gapLead)).map((c) => [c.path, c.edits])).toEqual([
      [GAP_SHARED, [{ oldText: 'a', newText: 'lead' }, { oldText: 'a', newText: 'lost' }]],
      [GAP_LOST, [{ oldText: 'a', newText: 'lost' }]],
      [GAP_OWN, [{ oldText: 'a', newText: 'own' }]],
    ]);
  });

  it.each([
    ['all runs are there', lead, [FORKED, SHARED]],
    ['the run in the middle is missing', gapLead, [GAP_LOST, GAP_OWN, GAP_SHARED]],
  ])('counts on the page the same files as the changeset when %s', async (_name, t, files) => {
    const { thread: main, subagents } = await pageOf(t);
    const counted = [...buildChangeset(main, []).map((c) => c.path), ...subagents.flatMap((r) => r.editedFiles ?? [])];
    expect([...new Set(counted)].sort()).toEqual(files);
    expect((await fullAnswer(t)).map((c) => c.path).sort()).toEqual(files);
  });

  describe.each([['was never there', neverThere], ['was removed', removed]])('when the main rollout %s', (_case, session) => {
    const { lead: main, files, cwd } = session;

    it.each(ways)('lists an edit that several runs copied once, and the own edits of each run, in the %s', async (_name, changesOf) => {
      expect(Object.fromEntries((await changesOf(main)).map((c) => [c.path, c.edits]))).toEqual({
        [files.shared]: [{ oldText: 'a', newText: 'lead' }, { oldText: 'a', newText: 'first' }],
        [files.nested]: [{ oldText: 'a', newText: 'nested' }],
        [files.second]: [{ oldText: 'a', newText: 'second' }],
      });
    });

    it.each([['full answer', ''], ['web page', '?images=url&subagents=summary']])(
      'keeps the copied turns in the joined thread, in the %s',
      async (_name, query) => {
        const { thread: joined, subagents } = (await get(`/api/sessions/${main.id}${query}`)) as SessionDetailResponse;
        expect(subagents).toEqual([]);
        const shown = joined.flatMap((t) =>
          t.blocks.flatMap((b) => {
            const what = b.kind === 'tool' ? b.id : b.kind === 'text' ? b.text : '';
            return what ? [`${what}${t.copied ? ' (copied)' : ''}`] : [];
          }),
        );
        expect(shown.sort()).toEqual([
          'call_by_first', 'call_by_first (copied)',
          ...Array(3).fill('call_by_lead (copied)'),
          'call_by_nested', 'call_by_second',
          ...Array(3).fill('leaderless question (copied)'),
        ]);
      },
    );

    it('counts each edit once in the index', async () => {
      const { rows } = (await get(`/api/analytics/impact?groupBy=file&project=${projectIdFromCwd(cwd)}`)) as ImpactResponse;
      expect(Object.fromEntries(rows.map((r) => [r.key, r.edits]))).toEqual({
        [files.shared]: 2, [files.nested]: 1, [files.second]: 1,
      });
    });
  });

  it('keeps the copied edits in the threads of the runs', async () => {
    const { runs } = (await get(`/api/sessions/${lead.id}/subagents?ids=${nestedRun.id}`)) as SubagentThreadsResponse;
    const calls = runs.flatMap((r) => r.thread).flatMap((t) => t.blocks.flatMap((b) => (b.kind === 'tool' ? [b.id] : [])));
    expect(calls).toEqual(expect.arrayContaining(['call_lead_edit', 'call_forked_shared', 'call_forked_file']));
  });

  it('counts each edit once in the index', async () => {
    const { rows } = (await get(
      `/api/analytics/impact?groupBy=file&project=${projectIdFromCwd(TEAM_CWD)}`,
    )) as ImpactResponse;
    expect(Object.fromEntries(rows.map((r) => [r.key, [r.edits, r.additions, r.deletions]]))).toEqual({
      [SHARED]: [2, 2, 2],
      [FORKED]: [1, 1, 1],
    });
  });

  it.each(ways)('still lists what a fork of the user copied, in the %s', async (_name, changesOf) => {
    for (const t of [root, child, grandchild]) {
      expect((await changesOf(t)).map((c) => [c.path, c.edits])).toEqual([[EDITED, [{ oldText: 'a', newText: 'b' }]]]);
    }
  });
});

describe('copied and own content at the fork point', () => {
  it('keeps an own question apart from a copied unanswered one', async () => {
    const rows = await events(boundary, `type = 'user'`);
    expect(rows.map((r) => [r.text, r.origin])).toEqual([
      ['answered', pending.id],
      ['unanswered parent question', pending.id],
      ['own question', null],
    ]);
  });

  it('counts a call copied before its usage was recorded only for the original', async () => {
    const q = `?project=${projectIdFromCwd(running.cwd)}`;
    expect((await get(`/api/analytics/agents${q}`)).rows).toEqual([
      expect.objectContaining({ connectorId: 'codex', responses: 2, toolCalls: 1 }),
    ]);
    const edits = await queryRows(
      conn,
      `SELECT session_id, edit_canonical FROM file_edits WHERE file_path = '${running.cwd}/mid.ts'`,
    );
    expect(edits).toHaveLength(2);
    expect(edits.filter((r) => r.edit_canonical).map((r) => r.session_id)).toEqual([running.id]);
  });

  it('counts the usage of a compaction that opens the first own turn', async () => {
    expect((await counts(long)).totalTokens).toBe(tokens(1));
    expect((await counts(compacting)).totalTokens).toBe(tokens(2, 3));
  });
});

describe('rollouts without UUIDv7 ids', () => {
  it('counts a fork as normal and marks nothing copied', async () => {
    expect(await events(legacyFork, 'forked_from_session_id IS NOT NULL')).toEqual([]);
    expect(await counts(legacy)).toMatchObject({ totalTokens: tokens(1), toolCallCount: 1 });
    expect(await counts(legacyFork)).toMatchObject({ totalTokens: tokens(1, 2), toolCallCount: 1 });
  });

  it('counts unrelated sessions that share a turn id and a running total', async () => {
    for (const t of unrelated) expect((await counts(t)).totalTokens).toBe(tokens(1));
  });
});

describe('forks whose original is missing', () => {
  it('counts the copied usage once across both, then hands it to the original when it appears', async () => {
    const copied = async () => {
      const found = await Promise.all(orphans.map(counts));
      return {
        tokens: found.map((s) => s.totalTokens - tokens(10)).sort((a, b) => a - b),
        toolCalls: found.map((s) => s.toolCallCount),
      };
    };
    expect(await copied()).toEqual({ tokens: [0, tokens(1, 2)], toolCalls: [0, 0] });

    save(missing, '9');
    await reindex();
    expect(await copied()).toEqual({ tokens: [0, 0], toolCalls: [0, 0] });
    expect(await counts(missing)).toMatchObject({ totalTokens: tokens(1, 2), toolCallCount: 1 });
  });
});
