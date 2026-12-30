import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InsightsResponse, SearchResponse } from '@claudescope/shared';
import { sandboxUser } from './golden-fixtures/index.js';
import { clock, envDir, LOCAL_MACHINE, put, putLines } from './golden-fixtures/shared.js';
import { normalise, readTable } from './golden.js';
import { mirrorRoot, writeMirrorMachine } from './mirror-fixture.js';

sandboxUser();

const { connectors } = await import('../src/connectors/registry.js');
const { rebuildIndex, reindex } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { registerRoutes } = await import('../src/routes/index.js');

type Row = Record<string, unknown>;
type SourceFile = [path: string, rows: Row[]];

const LOW_MACHINE = '20000000-0000-4000-8000-000000000002';
const HIGH_MACHINE = '30000000-0000-4000-8000-000000000003';
const DAY = '2026-07-06T09:00:00.000Z';
const at = clock(DAY);

const rate = { input: 0, output: 10, cacheWrite: 0, cacheRead: 0, contextWindow: 200_000 };
const PRICING = { models: { 'tie-a': rate, 'tie-b': rate }, default: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } };

function claude(base: Row) {
  let last: string | null = null;
  const row = (type: string, uuid: string, sec: number, message: Row, extra: Row): Row => {
    const parentUuid = last;
    last = uuid;
    return { type, uuid, parentUuid, timestamp: at(sec), isSidechain: false, ...base, message: { role: type, ...message }, ...extra };
  };
  return {
    user: (uuid: string, sec: number, content: unknown, extra: Row = {}) => row('user', uuid, sec, { content }, extra),
    reply: (uuid: string, sec: number, model: string, input: number, output: number, block: Row = { type: 'text', text: 'ok' }) =>
      row('assistant', uuid, sec, { id: `msg-${uuid}`, model, content: [block], usage: { input_tokens: input, output_tokens: output } }, {}),
  };
}

const bash = (id: string, command: string): Row => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const failed = (id: string, content: string): Row[] => [{ type: 'tool_result', tool_use_id: id, content, is_error: true }];

/** Everything the lists sort by is the same in each of these sessions; only names differ. */
function twin(n: number): Row[] {
  const id = `twin-${n}`;
  const w = claude({ sessionId: id, cwd: `/tie/twin-${n}` });
  const model = n % 2 ? 'tie-b' : 'tie-a';
  return [
    w.user(`${id}-u1`, 0, 'tied words'),
    w.reply(`${id}-a1`, 1, model, 40_000, 50_000, bash('t1', 'pnpm lint')),
    w.user(`${id}-u2`, 2, failed('t1', 'Exit code 127\npnpm: command not found')),
    w.reply(`${id}-a2`, 3, model, 170_000, 50_000, bash('t2', 'git push')),
    w.user(`${id}-u3`, 4, failed('t2', "The user doesn't want to proceed with this tool use. The tool use was rejected.")),
    w.reply(`${id}-a3`, 5, model, 170_000, 0),
    w.user(`${id}-u4`, 6, [{ type: 'text', text: '[Request interrupted by user]' }]),
    w.user(`${id}-u5`, 7, 'Summary of the work so far.', { isCompactSummary: true }),
  ];
}

/** 0.1 + 0.3 + 4.6 is 5, but 4.6 + 0.3 + 0.1 falls short of it in the last digit. */
function splitCost(root: string): SourceFile[] {
  const part = (file: string, name: string, output: number, extra: Row): SourceFile => {
    const w = claude({ sessionId: 'cost-split', cwd: '/tie/cost-split', gitBranch: `branch-${name}`, ...extra });
    return [join(root, '-tie-cost-split', file), [w.user(`${name}-u`, 3600, `part ${name}`), w.reply(`${name}-a`, 3601, 'tie-a', 0, output)]];
  };
  return [
    part('cost-split.jsonl', 'main', 10_000, {}),
    part('cost-split/subagents/agent-one.jsonl', 'one', 30_000, { isSidechain: true, agentId: 'one' }),
    part('cost-split/subagents/agent-two.jsonl', 'two', 460_000, { isSidechain: true, agentId: 'two' }),
  ];
}

function pi(): SourceFile[] {
  const base = join(envDir('PI_SESSIONS_DIR'), '--tie-agents--', '2026-07-06T09-00-00-000Z_pi-tie');
  const file = (path: string, id: string, tag: string): SourceFile => [path, [
    { type: 'session', version: 3, id, timestamp: at(7200), cwd: '/tie/agents' },
    { type: 'message', id: `${id}-u`, parentId: null, timestamp: at(7200), message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
    { type: 'message', id: `${id}-a`, parentId: null, timestamp: at(7201), message: { role: 'assistant', model: `model-${tag}`, provider: `provider-${tag}`, content: [{ type: 'text', text: 'ok' }], usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } } },
  ]];
  return [
    file(`${base}.jsonl`, 'pi-tie', 'b'),
    file(join(base, 'run-a', 'run-0', 'session.jsonl'), 'pi-child-0', 'c'),
    file(join(base, 'run-a', 'run-1', 'session.jsonl'), 'pi-child-1', 'a'),
  ];
}

/** Both machines hold `shared`, and the losing file goes on to name sessions of its own. */
function remoteFiles(mirror: string): SourceFile[] {
  const rows = (id: string, sec: number): Row[] => {
    const w = claude({ sessionId: id, cwd: `/tie/${id}` });
    return [w.user(`${id}-u`, sec, `from ${id}`), w.reply(`${id}-a`, sec + 1, `model-of-${id}`, 10, 0)];
  };
  return [
    [join(mirrorRoot(mirror, LOW_MACHINE, 'claude-code'), 'p', 'shared.jsonl'), rows('shared', 10_800)],
    [join(mirrorRoot(mirror, HIGH_MACHINE, 'claude-code'), 'p', 'several.jsonl'), [...rows('shared', 10_800), ...[4, 3, 2, 1].flatMap((n) => rows(`remote-${n}`, 10_840 - n))]],
  ];
}

function sources(): SourceFile[] {
  const root = envDir('CLAUDE_PROJECTS_DIR');
  const whole = claude({ sessionId: 'cost-whole', cwd: '/tie/cost-whole' });
  const agents = claude({ sessionId: 'cc-agents', cwd: '/tie/agents' });
  return [
    ...Array.from({ length: 8 }, (_, n): SourceFile => [join(root, `-tie-twin-${n}`, `twin-${n}.jsonl`), twin(n)]),
    ...splitCost(root),
    [join(root, '-tie-cost-whole', 'cost-whole.jsonl'), [whole.user('whole-u', 3600, 'whole'), ...[500_000, 0, 0].map((output, i) => whole.reply(`whole-a${i}`, 3601, 'tie-a', 0, output))]],
    [join(root, '-tie-agents', 'cc-agents.jsonl'), [agents.user('cc-agents-u', 7200, 'go'), agents.reply('cc-agents-a', 7201, 'tie-c', 300, 0)]],
    ...pi(),
    ...remoteFiles(join(envDir('CLAUDESCOPE_HOME'), 'mirror')),
  ];
}

const WINDOW = 'from=2026-07-01&to=2026-07-31&timeZone=UTC';
const RESPONSES = [
  '/api/projects',
  '/api/sessions?limit=100',
  '/api/sessions?sort=cost',
  '/api/sessions/cost-split',
  '/api/sessions/pi-tie',
  '/api/search?q=tied%20words',
  '/api/search?q=tied%20words&literal=true',
  // The three files of `cost-split` each have a match with the same time.
  '/api/search?q=part',
  '/api/search?q=part&literal=true',
  ...['project', 'model', 'agent', 'day'].map((groupBy) => `/api/analytics?${WINDOW}&groupBy=${groupBy}`),
  ...['cost', 'costPerResponse'].map((sort) => `/api/analytics/sessions?${WINDOW}&sort=${sort}`),
  `/api/analytics/activity?${WINDOW}&today=2026-07-06`,
  `/api/analytics/digest?${WINDOW}`,
  `/api/analytics/insights?${WINDOW}&agent=claude-code`,
];

let app: FastifyInstance;

const revealed = new Set<string>();

async function indexOneByOne(paths: string[]): Promise<Map<string, unknown>> {
  revealed.clear();
  await rebuildIndex();
  for (const path of paths) {
    revealed.add(path);
    expect((await reindex()).reindexed, path).toBe(1);
  }
  const out = new Map<string, unknown>();
  for (const url of RESPONSES) {
    const res = await app.inject({ url });
    expect(res.statusCode, url).toBe(200);
    out.set(url, normalise(res.json()));
  }
  out.set('files', normalise(await readTable('SELECT path, session_id, project_cwd FROM files', 'path')));
  return out;
}

let forward: Map<string, unknown>;
let backward: Map<string, unknown>;

beforeAll(async () => {
  const state = envDir('CLAUDESCOPE_HOME');
  put(join(state, 'pricing.json'), PRICING);
  put(join(state, 'machine.json'), { id: LOCAL_MACHINE, installNonce: 'tie', createdAt: DAY });
  for (const id of [LOW_MACHINE, HIGH_MACHINE]) writeMirrorMachine(join(state, 'mirror'), id);
  app = Fastify();
  await registerRoutes(app);
  for (const connector of connectors) {
    const { discover } = connector;
    connector.discover = (root) => discover(root).filter((f) => revealed.has(f.path));
  }
  const paths = sources().map(([path, rows]) => putLines(path, rows));
  forward = await indexOneByOne(paths);
  backward = await indexOneByOne(paths.reverse());
});
afterAll(async () => {
  await app.close();
  await closeConnection();
});

describe('tied rows keep their order whatever order the files were indexed in', () => {
  it.each([...RESPONSES, 'files'])('%s', (name) => {
    expect(backward.get(name)).toEqual(forward.get(name));
  });

  it.each(['', '&literal=true'])('with tied messages in one search result (%j)', (mode) => {
    const { sessions } = forward.get(`/api/search?q=part${mode}`) as SearchResponse;
    expect(sessions).toMatchObject([{ sessionId: 'cost-split', matchCount: 3 }]);
    expect(sessions[0]!.moreMatches).toHaveLength(2);
  });

  it('with tied evidence in every insight that lists sessions', () => {
    const { findings } = forward.get(RESPONSES.at(-1)!) as InsightsResponse;
    expect(new Set(findings.map((f) => f.detector))).toEqual(
      new Set(['repeated-tool-error', 'denied-calls', 'interrupts', 'context-pressure', 'model-fit']),
    );
    expect(findings.filter((f) => f.detector === 'context-pressure')).toHaveLength(3);
  });
});
