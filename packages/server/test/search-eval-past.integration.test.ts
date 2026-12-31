import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { SearchResult } from '@claudescope/shared';
import type { SearchCall } from '../perf/search-eval/calls.js';
import { bootApp, type App } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';

type Search = typeof import('../src/data/sessions/search.js');

/** Changes what the app's next search finds, as a replay that is wrong would. */
const nextSearch = vi.hoisted(() => ({ change: undefined as ((found: unknown[]) => unknown[]) | undefined }));
vi.mock('../src/data/sessions/search.js', async (original) => {
  const real = await original<Search>();
  const changed = (search: Search['searchSessions']): Search['searchSessions'] => async (...args) => {
    const { change } = nextSearch;
    nextSearch.change = undefined;
    const found = await search(...args);
    return change ? (change(found) as SearchResult[]) : found;
  };
  return { ...real, searchSessions: changed(real.searchSessions), searchLiteral: changed(real.searchLiteral) };
});

const root = mkdtempSync(join(tmpdir(), 'claudescope-search-past-'));
const projects = join(root, 'projects');
const HERE = '/tmp/here';
const THERE = '/tmp/there';
const CALL_AT = '2026-01-01T12:00:00.000Z';

interface Message {
  at?: string;
  text: string;
  role?: 'user' | 'assistant';
}
const pad = (words: number): string => 'filler '.repeat(words);
const before = (text: string, role?: Message['role'], minute = 0): Message => ({ at: `2026-01-01T11:${String(minute).padStart(2, '0')}:00.000Z`, text, role });
const after = (text: string, role?: Message['role']): Message => ({ at: '2026-01-01T12:00:00.001Z', text, role });

const rows: Record<string, unknown>[] = [];
/** Adds messages to a session. All sessions share one transcript, as each file adds to the time of a pass. */
function say(session: string, cwd: string, ...messages: Message[]): void {
  for (const { at, text, role = 'user' } of messages) {
    const uuid = `m${rows.length}`;
    rows.push({
      sessionId: session, cwd, isSidechain: false, type: role, uuid, parentUuid: null, timestamp: at,
      message: { id: uuid, role, content: [{ type: 'text', text }] },
    });
  }
  writeFileSync(join(projects, 'enc', 'all.jsonl'), jsonl(rows));
}

const call = (query: string, more: Partial<SearchCall> = {}): SearchCall => ({ id: 'c', ts: CALL_AT, query, literal: false, limit: 20, ...more });

const CASES: [string, SearchCall][] = [
  ['words', call('raid disk')],
  ['a digit', call('raid 5')],
  ['another script', call('ошибки серверов')],
  ['literal', call('RAID 5', { literal: true })],
  ['the user role', call('raid disk', { role: 'user' })],
  ['the assistant role', call('raid disk', { role: 'assistant' })],
  ['literal and a role', call('raid', { literal: true, role: 'assistant' })],
];

let app: App;
let conn: DuckDBConnection;
let past: typeof import('../perf/search-eval/past.js');
let hereId = '';
let inHere: string[];

/** What the app's search finds, without the fields of a session that later messages may change. */
async function realSearch({ query, literal, role }: SearchCall, project?: string) {
  const { searchLiteral, searchSessions } = await import('../src/data/sessions/search.js');
  const found = await (literal ? searchLiteral : searchSessions)(query, (role ?? 'all') as 'all', project, undefined, 'plain');
  return found.map(({ sessionId, messageUuid, score, matchCount, moreMatches }) => ({
    sessionId, messageUuid, matchCount, score: score.toFixed(9), more: moreMatches.map((m) => [m.messageUuid, m.score.toFixed(9)]),
  }));
}
type Found = Awaited<ReturnType<typeof realSearch>>;
const ids = (found: Found): string[] => found.map((f) => f.sessionId);

/** The answers that the app gave when only the messages from before the call existed. */
const then = new Map<SearchCall, { all: Found; here: Found }>();

beforeAll(async () => {
  mkdirSync(join(projects, 'enc'), { recursive: true });
  process.env.CLAUDE_PROJECTS_DIR = projects;
  process.env.CLAUDESCOPE_HOME = join(root, 'home');
  process.env.DUCKDB_PATH = join(root, 'index.duckdb');
  app = await bootApp(600_000);
  conn = await (await import('../src/db/duckdb.js')).getConnection();
  past = await import('../perf/search-eval/past.js');
  hereId = (await import('../src/data/projects/id.js')).projectIdFromCwd(HERE);

  say('raids', HERE, before(`raid raid ${pad(3)}`, 'user', 1), before(`raid ${pad(9)}`, 'assistant', 2));
  say('disks', HERE, before(`disk disk ${pad(3)}`, 'user', 3), before(`disk ${pad(9)}`, 'assistant', 4));
  say('exact', HERE, before(`a RAID 5 of ${pad(40)}`, 'user', 5));
  say('apart', HERE, before('5 of the raid', 'assistant', 6));
  say('literal', HERE, before(`${pad(20)} raid 5`, 'user', 6));
  say('ru', HERE, before(`ошибка на сервере ${pad(20)}`, 'user', 7), before('сервер упал', 'assistant', 8));
  say('ru-one', HERE, before('ошибка ошибка', 'user', 9));
  say('timed', HERE, before('numbat'));
  say('koala', HERE, before('koala here', 'user', 9));
  for (const session of ['lemur', 'lemur2', 'lemur3']) say(session, HERE, before('lemur here', 'user', 9));
  // More sessions than an answer holds, and better ones than those of the other project.
  for (let n = 0; n < 55; n++) {
    say(`there${n}`, THERE, before('disk disk disk raid 5 ошибка сервера', 'user', 10), before('raid 5 disk disk disk', 'assistant', 11));
  }
  await app.reindex();
  for (const [, c] of CASES) then.set(c, { all: await realSearch(c), here: await realSearch(c, hereId) });

  say('timeless', HERE, { text: 'numbat' });
  say('raids', HERE, after('disk'), { at: CALL_AT, text: 'raid 5', role: 'assistant' });
  say('ru-one', HERE, after('ошибка сервера'));
  say('disks', HERE, after('RAID 5'));
  for (let n = 0; n < 9; n++) say('koalas', THERE, after('koala here'));
  for (let n = 0; n < 60; n++) {
    say(`later${n}`, n % 2 ? HERE : THERE, after('raid 5 raid ошибка сервера сервера'), after('raid 5 raid', 'assistant'));
  }
  await app.reindex();
  inHere = (await past.projectSessions(conn))(hereId)!;
});

afterEach(() => {
  nextSearch.change = undefined;
});

afterAll(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe('a search as of an earlier time', () => {
  it.each(CASES)('finds what the app found then: %s', async (_, c) => {
    const { all, here } = then.get(c)!;
    expect(all).toHaveLength(50);
    expect(here.length).toBeGreaterThan(1);
    expect(await realSearch(c)).not.toEqual(all);
    expect(await realSearch(c, hereId)).not.toEqual(here);

    expect(await past.asOf(conn, c.ts, null, () => realSearch(c))).toEqual(all);
    expect(await past.asOf(conn, c.ts, inHere, () => realSearch(c))).toEqual(here);
    expect(await past.shippedSessions(conn, c, null)).toEqual(ids(all));
    expect(await past.shippedSessions(conn, c, inHere)).toEqual(ids(here));
  });

  it('keeps an order that only the word statistics of later messages turn around', async () => {
    const c = call('koala lemur');
    const two = ['koala', 'lemur'];
    expect(ids(await realSearch(c)).filter((id) => two.includes(id))).toEqual(['lemur', 'koala']);
    expect(await past.shippedSessions(conn, c, two)).toEqual(['koala', 'lemur']);
  });

  it('finds nothing in a project without sessions', async () => {
    expect(await past.shippedSessions(conn, call('raid'), [])).toEqual([]);
  });
});

describe('the index after a replay', () => {
  it.each([
    ['ended', async () => {}],
    ['failed', () => Promise.reject(new Error('search failed'))],
  ])('is whole and writable once the search %s', async (how, search) => {
    const c = call('raid disk');
    const whole = await realSearch(c);
    const replay = past.asOf(conn, CALL_AT, ['raids'], search);
    if (how === 'failed') await expect(replay).rejects.toThrow('search failed');
    else await replay;
    expect(await realSearch(c)).toEqual(whole);

    say(`new-${how}`, HERE, after(`wombat${how}`));
    await app.reindex();
    expect(ids(await realSearch(call(`wombat${how}`)))).toEqual([`new-${how}`]);
  });
});

describe('hasParity', () => {
  it.each(CASES)('counts the messages after the call too, and tells a missing or moved session: %s', async (_, c) => {
    expect(await past.hasParity(conn, c)).toBe(true);
    for (const change of [(found: unknown[]) => found.slice(0, -1), (found: unknown[]) => found.toReversed()]) {
      nextSearch.change = change;
      expect(await past.hasParity(conn, c)).toBe(false);
    }
  });

  it('counts a message without a time, which a replay at the time of a call leaves out', async () => {
    const c = call('numbat');
    expect(ids(await realSearch(c)).sort()).toEqual(['timed', 'timeless']);
    expect(await past.hasParity(conn, c)).toBe(true);
    expect(await past.shippedSessions(conn, c, null)).toEqual(['timed']);
  });
});
