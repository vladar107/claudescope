import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ProjectMeta, SessionDetailResponse, SessionMeta } from '@claudescope/shared';
import { NO_PROJECT_CWD } from '../src/connectors/canonical.js';
import { jsonl, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-codexclient-'));
const codexDir = join(work, 'codex');
const claudeDir = join(work, 'claude');

process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.CLAUDE_PROJECTS_DIR = claudeDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

type Line = { type: string; payload: Record<string, unknown> };
interface Rollout {
  id: string;
  cwd: string;
  originator?: string;
  lines: Line[];
}

const DESKTOP = 'Codex Desktop';
const v7 = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;

const said = (role: 'user' | 'assistant', text: string): Line => ({
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const turn = (n: number, question: string): Line[] => [
  { type: 'turn_context', payload: { turn_id: v7(n), model: 'gpt-5.4' } },
  said('user', question),
  said('assistant', `answer to ${question}`),
];

function rollout(n: number, cwd: string, originator?: string, extra: Record<string, unknown> = {}, body = turn(n + 1, 'a question')): Rollout {
  const id = v7(n);
  const payload = { id, cwd, model_provider: 'openai', ...(originator === undefined ? {} : { originator }), ...extra };
  return { id, cwd, originator, lines: [{ type: 'session_meta', payload }, ...body] };
}

const fork = (parent: Rollout, n: number, originator: string, own: Line[]): Rollout =>
  rollout(n, parent.cwd, originator, { forked_from_id: parent.id }, [...parent.lines, ...own]);

function save(r: Rollout): void {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `rollout-2026-01-01T10-00-00-${r.id}.jsonl`),
    jsonl(r.lines.map((line, i) => ({ timestamp: ts(i), ...line }))),
  );
}

const CHATS = '/Users/tester/Documents/Codex';
const chat = rollout(100, `${CHATS}/2026-02-03/plan a trip`, DESKTOP);
const windowsChat = rollout(110, String.raw`C:\Users\tester\Documents\Codex\2026-02-04\sort-files`, DESKTOP);
const spawnedBy = (parentId: string): Record<string, unknown> => ({
  thread_source: 'subagent',
  source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_role: 'worker' } } },
});
const chatSubagent = rollout(
  120,
  chat.cwd,
  'codex_exec',
  spawnedBy(chat.id),
  [...turn(121, 'first step'), ...turn(122, 'second step'), ...turn(123, 'third step')],
);

const untouchedChatFork = fork(chat, 130, DESKTOP, []);

// The rollouts of these chats are not saved, only those of their subagents.
const lostChat = rollout(140, `${CHATS}/2026-02-06/lost chat`, DESKTOP);
const lostForkedChat = rollout(150, `${CHATS}/2026-02-06/lost forked chat`, DESKTOP);
const leftSubagents = [
  rollout(145, lostChat.cwd, DESKTOP, spawnedBy(lostChat.id)),
  rollout(
    155,
    lostForkedChat.cwd,
    DESKTOP,
    { ...spawnedBy(lostForkedChat.id), forked_from_id: lostForkedChat.id },
    [...lostForkedChat.lines, ...turn(156, 'forked work')],
  ),
];
const chats = [chat, windowsChat, untouchedChatFork, lostChat, lostForkedChat];

const nearMisses = [
  rollout(200, '/tmp/cxclient-app', DESKTOP),
  rollout(210, `${CHATS}/budget`, DESKTOP),
  rollout(220, `${CHATS}/budget/app`, DESKTOP),
  rollout(230, `${CHATS}/2026-02-03`, DESKTOP),
  rollout(240, `${chat.cwd}/src`, DESKTOP),
  rollout(250, `${CHATS}/2026-02-05/from the terminal`, 'codex-tui'),
  rollout(260, `${CHATS}/2026-02-05/from an unknown client`),
];

const CLIENTS_CWD = '/tmp/cxclient-clients';
const clients: [Rollout, string | undefined][] = [
  [rollout(300, CLIENTS_CWD, 'codex-tui'), 'cli'],
  [rollout(310, CLIENTS_CWD, 'codex_cli_rs'), 'cli'],
  [rollout(320, CLIENTS_CWD, DESKTOP), DESKTOP],
  [rollout(330, CLIENTS_CWD, 'codex_exec'), 'codex_exec'],
  [rollout(340, CLIENTS_CWD, 'JetBrains.GoLand'), 'JetBrains.GoLand'],
  [rollout(350, CLIENTS_CWD), undefined],
];
const CLAUDE_ID = 'claude-terminal';

const terminalOrigin = rollout(400, '/tmp/cxclient-forks', 'codex-tui');
const appFork = fork(terminalOrigin, 410, DESKTOP, turn(411, 'continue in the app'));
const desktopOrigin = rollout(420, '/tmp/cxclient-forks', DESKTOP);
const terminalFork = fork(desktopOrigin, 430, 'codex-tui', turn(431, 'continue in the terminal'));
const untouchedFork = fork(desktopOrigin, 440, 'codex-tui', []);

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let sessions: Map<string, SessionMeta>;
let projects: Map<string, ProjectMeta>;
let projectIdFromCwd: (cwd: string) => string;

const get = async <T>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
const surfaceOf = (r: Rollout): string | undefined => {
  const meta = sessions.get(r.id);
  expect(meta, `${r.id} is not listed`).toBeDefined();
  return meta!.surface;
};

beforeAll(async () => {
  for (const r of [chat, windowsChat, chatSubagent, untouchedChatFork, ...leftSubagents, ...nearMisses, ...clients.map(([r]) => r)]) save(r);
  for (const r of [terminalOrigin, appFork, desktopOrigin, terminalFork, untouchedFork]) save(r);
  mkdirSync(join(claudeDir, '-tmp-cxclient-clients'), { recursive: true });
  writeFileSync(
    join(claudeDir, '-tmp-cxclient-clients', `${CLAUDE_ID}.jsonl`),
    jsonl([{
      type: 'user', uuid: 'c-u1', parentUuid: null, sessionId: CLAUDE_ID, timestamp: ts(0), cwd: CLIENTS_CWD,
      isSidechain: false, entrypoint: 'cli', message: { role: 'user', content: 'hello' },
    }]),
  );

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ projectIdFromCwd } = await import('../src/data/projects/id.js'));
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
  sessions = new Map((await get<SessionMeta[]>('/api/sessions?limit=500')).map((s) => [s.id, s]));
  projects = new Map((await get<ProjectMeta[]>('/api/projects')).map((p) => [p.cwd, p]));
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('a desktop app chat outside of any project', () => {
  it('shares one project with the others, also from Windows and with a busier subagent', () => {
    const group = projectIdFromCwd(NO_PROJECT_CWD);
    expect([chat, windowsChat].map((r) => sessions.get(r.id)?.projectId)).toEqual([group, group]);
    expect(projects.get(NO_PROJECT_CWD)).toMatchObject({
      sessionCount: chats.length,
      surfaces: [{ surface: DESKTOP, sessionCount: chats.length }],
    });
    expect(chats.filter((r) => projects.has(r.cwd))).toEqual([]);
  });

  it.each([
    ['a fork of it has no turn of its own yet', untouchedChatFork],
    ['only the file of its subagent is left', lostChat],
    ['only the file of its forked subagent is left', lostForkedChat],
  ])('stays in that project when %s', (_case, r) => {
    expect(sessions.get(r.id)?.projectId).toBe(projectIdFromCwd(NO_PROJECT_CWD));
  });

  it.each(nearMisses.map((r) => [r.cwd, r.originator ?? 'no client', r] as const))(
    'does not include a session in %s from %s',
    (cwd, _client, r) => {
      expect(sessions.get(r.id)?.projectId).toBe(projectIdFromCwd(cwd));
      expect(projects.get(cwd)?.sessionCount).toBe(1);
    },
  );

  it('is resumed in its real folder', async () => {
    for (const r of [chat, windowsChat]) {
      const { resume } = await get<SessionDetailResponse>(`/api/sessions/${r.id}`);
      expect(resume).toMatchObject({ cwd: r.cwd, resumeCommand: `cd '${r.cwd}' && codex resume ${r.id}` });
    }
  });
});

describe('the client of a Codex session', () => {
  it('is its originator, with one value for the terminal UI, and absent when not recorded', () => {
    expect(clients.map(([r]) => surfaceOf(r))).toEqual(clients.map(([, surface]) => surface));
    expect('surface' in sessions.get(clients.at(-1)![0].id)!).toBe(false);
  });

  it('filters sessions, and the terminal filter holds both agents', async () => {
    const ids = async (surface: string): Promise<string[]> => {
      const query = `project=${projectIdFromCwd(CLIENTS_CWD)}&surface=${encodeURIComponent(surface)}`;
      return (await get<SessionMeta[]>(`/api/sessions?${query}`)).map((s) => s.id).sort();
    };
    expect(await ids('cli')).toEqual([v7(300), v7(310), CLAUDE_ID]);
    expect(await ids(DESKTOP)).toEqual([v7(320)]);
    expect(await ids('codex-tui')).toEqual([]);
  });

  it('is counted per project', () => {
    const counts = projects.get(CLIENTS_CWD)!.surfaces.map((s) => [s.surface, s.sessionCount]);
    expect(Object.fromEntries(counts)).toEqual({ cli: 3, [DESKTOP]: 1, codex_exec: 1, 'JetBrains.GoLand': 1 });
  });

  it('is for a fork the client that started the fork, not that of the copied turns', () => {
    expect([terminalOrigin, appFork].map(surfaceOf)).toEqual(['cli', DESKTOP]);
    expect([desktopOrigin, terminalFork].map(surfaceOf)).toEqual([DESKTOP, 'cli']);
  });

  it('is known for a fork that has no turn of its own yet', () => {
    expect(surfaceOf(untouchedFork)).toBe('cli');
  });
});
