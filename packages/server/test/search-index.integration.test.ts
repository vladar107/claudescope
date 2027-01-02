import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import Fastify from 'fastify';
import type { SearchMatch, SearchResult, SearchType } from '@claudescope/shared';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, OLD_SEARCH_SCHEMA, tick, writeOldSearchIndex, type App, type Row } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-search-index-'));
let work = '';
let worlds = 0;
let app: App;

const file = (session: string): string => join(work, 'projects', 'enc-proj', `${session}.jsonl`);

const turns = (session: string, texts: string[], uuids = session): object[] =>
  texts.map((text, n) => ({
    sessionId: session, cwd: '/tmp/proj', isSidechain: false, type: 'user', uuid: `${uuids}-${n}`, parentUuid: null,
    timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
    message: { role: 'user', content: text },
  }));

/** Writes a session with one user turn per text; the n-th turn keeps its uuid when the file is written again. */
function put(session: string, texts: string[], uuids = session): void {
  writeFileSync(file(session), jsonl(turns(session, texts, uuids)));
}

/** Writes sessions with the same texts into one file, as a file for each of them takes long to read. */
function putMany(name: string, sessions: string[], texts: string[]): void {
  writeFileSync(file(name), jsonl(sessions.flatMap((session) => turns(session, texts))));
}

async function restart(patch?: (connectors: readonly AgentConnector[]) => void): Promise<void> {
  await app.close();
  app = await bootApp(600_000, patch);
}

async function sessionsFor(q: string): Promise<string[]> {
  const { searchSessions } = await import('../src/data/sessions/search.js');
  return (await searchSessions(q, 'all', undefined, undefined, 'plain')).map((r) => r.sessionId).sort();
}

const indexRows = async (): Promise<Row[][]> => [
  await app.rows('SELECT doc_id::VARCHAR AS doc, text_hash::VARCHAR AS hash, len FROM search_docs ORDER BY ALL'),
  await app.rows('SELECT term, doc_id::VARCHAR AS doc, tf FROM search_terms ORDER BY ALL'),
];

/** Every message of an answer, in its order: the best one of a session, then its other ones. */
const messages = (hits: SearchResult[]): SearchMatch[] => hits.flatMap((h) => [h, ...h.moreMatches]);
const uuids = (hits: SearchResult[]): string[] => messages(hits).map((m) => m.messageUuid);

const docOf = (uuid: string): string => `(SELECT doc_id FROM events WHERE uuid = '${uuid}')`;

beforeEach(async () => {
  work = join(root, `w${++worlds}`);
  mkdirSync(join(work, 'projects', 'enc-proj'), { recursive: true });
  process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
  process.env.CLAUDESCOPE_HOME = join(work, 'home');
  process.env.DUCKDB_PATH = join(work, 'index.duckdb');
  app = await bootApp(600_000);
});

afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('ranked search after each pass', () => {
  it('finds new text at once, and leaves nothing of text that was replaced or deleted', async () => {
    put('kept', ['quokkazero stays']);
    put('live', ['quokkaone first']);
    await app.reindex();
    expect(await sessionsFor('quokkaone')).toEqual(['live']);

    put('live', ['quokkatwo instead', 'quokkathree appended']);
    await app.reindex();
    expect(await sessionsFor('quokkatwo')).toEqual(['live']);
    expect(await sessionsFor('quokkathree')).toEqual(['live']);
    expect(await sessionsFor('quokkaone')).toEqual([]);
    expect(await app.rows(`SELECT * FROM search_terms WHERE term = 'quokkaon' OR term = 'quokkaone'`)).toEqual([]);

    rmSync(file('live'));
    await app.reindex();
    expect(await sessionsFor('quokkatwo')).toEqual([]);
    expect(await sessionsFor('quokkazero')).toEqual(['kept']);
    const kept = await app.rows(`SELECT doc_id FROM events WHERE session_id = 'kept'`);
    expect(kept).toHaveLength(1);
    expect(await app.rows('SELECT doc_id FROM search_docs')).toEqual(kept);
    expect(await app.rows('SELECT DISTINCT doc_id FROM search_terms')).toEqual(kept);
  });

  it('keeps fork copies apart: both are found, and one outlives the other', async () => {
    put('orig', ['numbat shared'], 'shared');
    put('fork', ['numbat shared'], 'shared');
    await app.reindex();
    expect(await sessionsFor('numbat')).toEqual(['fork', 'orig']);

    rmSync(file('orig'));
    await app.reindex();
    expect(await sessionsFor('numbat')).toEqual(['fork']);
  });

  it('indexes every document of an update with more text than one slice', async () => {
    const total = 401;
    const marked = (n: number, chars: number): string => `${'padding '.repeat(chars / 8)} wombat${n}x`;
    // One document alone is larger than a slice, and the others fill more than one.
    put('big', Array.from({ length: total }, (_, n) => marked(n, n === 200 ? 2_400_000 : 8_000)));
    await app.reindex();

    expect(await app.rows('SELECT count(*) AS n, count(DISTINCT doc_id) AS ids, count(text_hash) AS done FROM search_docs')).toEqual([
      { n: total, ids: total, done: total },
    ]);
    const own = `term = 'wombat' || split_part(e.uuid, '-', 2) || 'x' AND tf = 1`;
    expect(
      await app.rows(`
        SELECT count(*) AS n, count(*) FILTER (WHERE ${own}) AS own,
          sum(tf) FILTER (WHERE term = 'pad')::BIGINT AS padding
        FROM search_terms t JOIN events e USING (doc_id)`),
    ).toEqual([{ n: total * 2, own: total, padding: 400 * 1_000 + 300_000 }]);
  });
});

describe('the order of a ranked query', () => {
  const pad = (words: number): string => 'filler '.repeat(words);
  /** Messages that match no query, so that a word of the query is rare enough to score. */
  const others = (n: number): void => put('others', Array.from({ length: n }, () => 'unrelated message'));

  async function ranked(q: string, filters: { type?: SearchType; project?: string; machine?: string } = {}): Promise<SearchResult[]> {
    const { searchSessions } = await import('../src/data/sessions/search.js');
    return searchSessions(q, filters.type ?? 'all', filters.project, filters.machine, 'plain');
  }
  const ids = (hits: SearchResult[]): string[] => hits.map((h) => h.sessionId);
  const scoreOf = (hits: SearchResult[], uuid: string): number => messages(hits).find((m) => m.messageUuid === uuid)!.score;

  /** The score of each message before the share of its session. */
  async function bm25(q: string): Promise<(uuid: string) => number> {
    const { queryTerms, searchScoresSql } = await import('../src/db/search-query.js');
    const { getConnection } = await import('../src/db/duckdb.js');
    const { terms } = await queryTerms(await getConnection(), q);
    const rows = await app.rows(`SELECT e.uuid, s.score FROM (${searchScoresSql(terms)}) s JOIN events e USING (doc_id)`);
    const scores = new Map(rows.map((r) => [String(r.uuid), Number(r.score)]));
    return (uuid) => scores.get(uuid)!;
  }

  it('with a digit has the messages with only some of the words, by score', async () => {
    put('s', [`the database is down ${pad(30)}`, 'move the slow database to the ssd', 'nothing in common']);
    await app.reindex();
    expect(uuids(await ranked('raid 5 slow database move to ssd'))).toEqual(['s-1', 's-0']);
  });

  it('with a digit puts, in a session, every word before a better score, and among those the literal query first', async () => {
    put('s', [
      'raid raid raid',
      `the disks: RAID 5 ${pad(60)}`,
      `5 disks in a raid ${pad(20)}`,
      '5 of the raid',
    ]);
    others(30);
    await app.reindex();
    const hits = await ranked('raid 5');
    expect(uuids(hits)).toEqual(['s-1', 's-3', 's-2']);
    expect(hits[0]!.matchCount).toBe(4);
    const score = await bm25('raid 5');
    for (const better of ['s-0', 's-3']) expect(score(better), better).toBeGreaterThan(score('s-1'));
    expect(score('s-0')).toBeGreaterThan(score('s-2'));
  });

  it.each([
    ['v0.1', 'v0.17 v0.17 v0.17', 'v0 was out on day 1'],
    ['CLA-10', 'CLA-100 cla cla', '10 cards of cla'],
  ])('does not take longer words for the words of %j', async (q, longer, apart) => {
    put('s', [longer, `${apart} ${pad(60)}`, `${q.toLowerCase()} ${pad(60)}`]);
    await app.reindex();
    expect(uuids(await ranked(q))).toEqual(['s-2', 's-1', 's-0']);
  });

  it.each([
    ['CLA-10', 'CLA-100 is done, 10 files changed', 'cla-10'],
    ['v0.1', 'v0.17 and v0x1 replace v0 since day 1', 'v0.1'],
    ['10 files', '110 files, 10 new files', '10 files'],
    ['мир 7', 'кумир 7, мир', 'Мир 7'],
    ['use deploy2', 'deploy2 in use', 'use deploy2部'],
    ['#222', '222 222', 'PR#222'],
    ['CLA-10', 'CLA-100 is done, 10 files changed', 'CLA-100, then CLA-10'],
  ])('puts the whole phrase %j before a better score of %j (%j)', async (q, apart, whole) => {
    put('apart', [apart]);
    put('whole', [`${whole} ${pad(60)}`]);
    others(30);
    await app.reindex();
    const score = await bm25(q);
    expect(score('apart-0')).toBeGreaterThan(score('whole-0'));
    expect(ids(await ranked(q))).toEqual(['whole', 'apart']);
  });

  it('with a digit puts a text that cuts a word after the whole phrase and before only some of the words', async () => {
    put('s', ['cla cla cla', `CLA-100 is done, 10 files changed ${pad(20)}`, `cla-10 ${pad(60)}`]);
    others(30);
    await app.reindex();
    const score = await bm25('CLA-10');
    expect(score('s-0')).toBeGreaterThan(score('s-1'));
    expect(score('s-1')).toBeGreaterThan(score('s-2'));
    expect(uuids(await ranked('CLA-10'))).toEqual(['s-2', 's-1', 's-0']);
  });

  it('with a digit ranks partial matches by score, also when longer words contain the query', async () => {
    put('s', [`CLA-100 ${pad(60)}`, 'cla cla cla']);
    await app.reindex();
    const hits = await ranked('CLA-10');
    expect(scoreOf(hits, 's-1')).toBeGreaterThan(scoreOf(hits, 's-0'));
    expect(uuids(hits)).toEqual(['s-1', 's-0']);
  });

  it('with a digit counts neither punctuation nor stop words as words to match', async () => {
    put('s', [`fix for issue 222 is in api/v2, released as v0.34.0 today ${pad(60)}`, 'the api api of v0 v0', 'the of and']);
    others(30);
    await app.reindex();

    for (const q of ['222', '#222', '222?', 'the 222', '(the #222)']) expect(uuids(await ranked(q)), q).toEqual(['s-0']);
    for (const q of ['api/v2', '/api/v2', 'v0.34.0', 'v0.34.0.', '222 of the api', 'the (api), #222?']) {
      const hits = await ranked(q);
      expect(uuids(hits), q).toEqual(['s-0', 's-1']);
      expect(scoreOf(hits, 's-1'), q).toBeGreaterThan(scoreOf(hits, 's-0'));
    }
    for (const q of ['#223', 'the 223?']) expect(await ranked(q), q).toEqual([]);
  });

  it('with a digit keeps a message with every word among more partial matches than a session shows', async () => {
    put('s', [`5 disks in a raid ${pad(5_000)}`, ...Array.from({ length: 60 }, () => 'raid raid raid')]);
    others(200);
    await app.reindex();
    const [hit, ...rest] = await ranked('raid 5');
    expect(rest).toEqual([]);
    expect(hit).toMatchObject({ messageUuid: 's-0', matchCount: 61 });
    expect(hit!.moreMatches).toHaveLength(2);
    expect(hit!.moreMatches[0]!.score).toBeGreaterThan(hit!.score);
  });

  it('with a digit keeps an exact match among more sessions than the answer holds', async () => {
    putMany('partials', Array.from({ length: 55 }, (_, n) => `partial${n}`), ['raid raid raid', '5 5 5']);
    put('exact', [`the RAID 5 disks ${pad(1_000)}`]);
    others(200);
    await app.reindex();
    const hits = await ranked('raid 5');
    expect(hits).toHaveLength(50);
    expect(new Set(ids(hits)).size).toBe(50);
    expect(hits[0]!.sessionId).toBe('exact');
    expect(hits[1]!.score).toBeGreaterThan(hits[0]!.score);
  });

  it('with a digit keeps to the role, project and machine filters', async () => {
    const { projectIdFromCwd } = await import('../src/data/projects/id.js');
    const write = (session: string, cwd: string): void =>
      writeFileSync(
        file(session),
        jsonl(
          (['user', 'assistant'] as const).flatMap((role) =>
            ['raid 5', 'raid'].map((text, n) => ({
              sessionId: session, cwd, isSidechain: false, type: role, uuid: `${session}-${role}-${n}`, parentUuid: null,
              timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
              message: { id: `${session}-${role}-${n}`, role, content: [{ type: 'text', text }] },
            })),
          ),
        ),
      );
    write('here', '/tmp/here');
    write('there', '/tmp/there');
    await app.reindex();
    await app.run(`UPDATE sessions SET machine_id = 'elsewhere' WHERE id = 'there'`);

    const found = async (filters: Parameters<typeof ranked>[1]) =>
      (await ranked('raid 5', filters)).map((h) => [h.sessionId, h.matchCount]).sort();
    expect(await found({})).toEqual([['here', 4], ['there', 4]]);
    expect(await found({ type: 'user' })).toEqual([['here', 2], ['there', 2]]);
    expect(uuids(await ranked('raid 5', { type: 'user' })).sort()).toEqual(['here-user-0', 'here-user-1', 'there-user-0', 'there-user-1']);
    expect(await found({ project: projectIdFromCwd('/tmp/there') })).toEqual([['there', 4]]);
    expect(await found({ machine: 'elsewhere' })).toEqual([['there', 4]]);
  });

  it('without a digit goes by score only, not by every word or the literal query', async () => {
    put('s', [`raid disk ${pad(60)}`, 'raid raid raid']);
    others(30);
    await app.reindex();
    const hits = await ranked('raid disk');
    expect(uuids(hits)).toEqual(['s-1', 's-0']);
    expect(scoreOf(hits, 's-1')).toBeGreaterThan(scoreOf(hits, 's-0'));
  });

  it('has a session once, with its three best messages, and scores weighed by the share of the words it has', async () => {
    // Two terms: `the` is a stop word, and `raids` has the stem of `raid`.
    const q = 'the raids raid disk';
    put('both', [`raid ${pad(9)}`, `raid ${pad(3)}`, 'nothing in common', `disk ${pad(40)}`, `raid ${pad(6)}`, `raid ${pad(20)}`]);
    put('one', ['raid raid raid']);
    others(30);
    await app.reindex();

    const hits = await ranked(q);
    const score = await bm25(q);
    expect(score('one-0')).toBeGreaterThan(score('both-1'));
    expect(hits.map((h) => [h.sessionId, h.matchCount])).toEqual([['both', 5], ['one', 1]]);
    expect(uuids(hits)).toEqual(['both-1', 'both-4', 'both-0', 'one-0']);
    for (const uuid of ['both-1', 'both-4', 'both-0']) expect(scoreOf(hits, uuid), uuid).toBeCloseTo(score(uuid), 9);
    expect(scoreOf(hits, 'one-0')).toBeCloseTo(score('one-0') / 2, 9);
    expect(hits[1]!.moreMatches).toEqual([]);
  });

  it('counts a word that no message has in the share', async () => {
    put('s', ['raid disk']);
    others(30);
    await app.reindex();
    const q = 'raid disk nosuchword';
    expect(scoreOf(await ranked(q), 's-0')).toBeCloseTo(((await bm25(q))('s-0') * 2) / 3, 9);
  });

  it('counts the words of a query in different messages of a session for the share', async () => {
    const q = 'ошибки серверов';
    put('spread', [`ошибка ${pad(3)}`, `сервер ${pad(40)}`]);
    put('one', ['ошибка ошибка ошибка']);
    others(30);
    await app.reindex();
    const hits = await ranked(q);
    const score = await bm25(q);
    for (const uuid of ['spread-0', 'spread-1']) {
      expect(score('one-0'), uuid).toBeGreaterThan(score(uuid));
      expect(scoreOf(hits, uuid), uuid).toBeCloseTo(score(uuid), 9);
    }
    expect(ids(hits)).toEqual(['spread', 'one']);
    expect(scoreOf(hits, 'one-0')).toBeCloseTo(score('one-0') / 2, 9);
  });

  it('with a role counts only its messages for the share, the score and the number of matches', async () => {
    const say = (role: 'user' | 'assistant', n: number, text: string): Row => ({
      sessionId: 's', cwd: '/tmp/proj', isSidechain: false, type: role, uuid: `${role}-${n}`, parentUuid: null,
      timestamp: '2026-01-01T00:00:00.000Z', message: { id: `${role}-${n}`, role, content: [{ type: 'text', text }] },
    });
    writeFileSync(file('s'), jsonl([say('user', 0, `raid ${pad(9)}`), say('assistant', 0, 'raid raid'), say('assistant', 1, 'disk')]));
    others(30);
    await app.reindex();

    const q = 'raid disk';
    const score = await bm25(q);
    expect(await ranked(q)).toMatchObject([{ matchCount: 3 }]);
    const [asUser] = await ranked(q, { type: 'user' });
    expect(asUser).toMatchObject({ messageUuid: 'user-0', role: 'user', matchCount: 1, moreMatches: [] });
    expect(asUser!.score).toBeCloseTo(score('user-0') / 2, 9);
    const asAssistant = await ranked(q, { type: 'assistant' });
    expect(asAssistant).toMatchObject([{ matchCount: 2 }]);
    expect(uuids(asAssistant).sort()).toEqual(['assistant-0', 'assistant-1']);
    for (const uuid of ['assistant-0', 'assistant-1']) expect(scoreOf(asAssistant, uuid)).toBeCloseTo(score(uuid), 9);
  });

  it('with a digit does not put a session first for a message with every word', async () => {
    put('whole', [`5 disks in a raid ${pad(200)}`]);
    put('spread', ['raid raid raid', '5 5 5']);
    put('partial', ['raid raid raid raid raid']);
    others(30);
    await app.reindex();
    const hits = await ranked('raid 5');
    const score = await bm25('raid 5');
    expect(score('partial-0') / 2).toBeGreaterThan(score('whole-0'));
    expect(ids(hits)).toEqual(['spread', 'partial', 'whole']);
  });

  it.each([['exact matches', 'raid 5'], ['every word', '5 raid']])(
    'with a digit ranks a session by its highest score, also when its first message has a lower one (%s)',
    async (_, start) => {
      put('high', [`${start} ${pad(60)}`, 'raid raid raid']);
      put('low', [`${start} ${pad(20)}`]);
      others(30);
      await app.reindex();
      const hits = await ranked('raid 5');
      const score = await bm25('raid 5');
      expect(uuids(hits)).toEqual(['high-0', 'high-1', 'low-0']);
      expect(score('high-1')).toBeGreaterThan(score('low-0'));
      expect(score('low-0')).toBeGreaterThan(score('high-0'));
      expect(hits[0]!.score).toBeCloseTo(score('high-0'), 9);
    },
  );

  it('with a digit takes no session for an exact match that has the text and the words in different messages', async () => {
    put('apart', ['v0.17 v0.17', 'v0 v0 on day 1', '1 1 1']);
    put('exact', [`V0.1 is out ${pad(200)}`]);
    others(30);
    await app.reindex();
    const hits = await ranked('v0.1');
    expect(ids(hits)).toEqual(['exact', 'apart']);
    expect(hits[1]!.score).toBeGreaterThan(hits[0]!.score);
  });

  it('with a digit takes a query with a quote as it is written', async () => {
    put('s', ['don 5 don 5', `it's: DON'T 5 ${pad(60)}`]);
    others(30);
    await app.reindex();
    const hits = await ranked("don't 5");
    expect(uuids(hits)).toEqual(['s-1', 's-0']);
    expect(scoreOf(hits, 's-0')).toBeGreaterThan(scoreOf(hits, 's-1'));
  });

  it('counts each of very many words', async () => {
    const words = Array.from({ length: 200 }, (_, n) => `w${n}x`);
    put('all', [words.toReversed().join(' ')]);
    put('spread', [words.slice(0, 100).join(' '), words.slice(100, 199).join(' ')]);
    put('last', [words[199]!]);
    others(30);
    await app.reindex();
    const q = words.join(' ');
    const hits = await ranked(q);
    const score = await bm25(q);
    expect(uuids(hits).sort()).toEqual(['all-0', 'last-0', 'spread-0', 'spread-1']);
    for (const [uuid, share] of [['all-0', 1], ['spread-0', 199 / 200], ['spread-1', 199 / 200], ['last-0', 1 / 200]] as const) {
      expect(scoreOf(hits, uuid), uuid).toBeCloseTo(score(uuid) * share, 9);
    }
  });
});

describe('the order of messages that match equally well', () => {
  it('is the newest first, then those without a time by their id, in a ranked and in a literal query', async () => {
    const { searchLiteral, searchSessions } = await import('../src/data/sessions/search.js');
    // Enough of them for ids on both sides of the largest signed number.
    put('undated', Array.from({ length: 12 }, () => 'raid'));
    put('dated', Array.from({ length: 5 }, () => 'raid'));
    await app.reindex();
    await app.run(`UPDATE events SET ts = NULL WHERE session_id = 'undated' OR uuid IN ('dated-2', 'dated-3', 'dated-4')`);
    const undated = async (session: string): Promise<string[]> =>
      (await app.rows(`SELECT uuid FROM events WHERE session_id = '${session}' AND ts IS NULL ORDER BY doc_id`)).map((r) => String(r.uuid));

    const inOrder = ['dated-1', 'dated-0', (await undated('dated'))[0], ...(await undated('undated')).slice(0, 3)];
    for (const search of [searchSessions, searchLiteral]) {
      expect(uuids(await search('raid', 'all', undefined, undefined, 'plain')), search.name).toEqual(inOrder);
    }
  });
});

describe('the order of a literal query', () => {
  async function literal(q: string, type: SearchType = 'all'): Promise<SearchResult[]> {
    const { searchLiteral } = await import('../src/data/sessions/search.js');
    return searchLiteral(q, type, undefined, undefined, 'plain');
  }

  it('is the newest matching message, between the sessions and in each', async () => {
    const other = (n: number): string[] => Array.from({ length: n }, () => 'other text');
    put('middle', Array.from({ length: 5 }, (_, n) => 'raid 5 '.repeat(6 - n)));
    put('newest', [...other(7), 'about RAID 5']);
    put('oldest', ['raid 5', ...other(20)]);
    await app.reindex();
    const hits = await literal('raid 5');
    expect(hits.map((h) => [h.sessionId, h.matchCount])).toEqual([['newest', 1], ['middle', 5], ['oldest', 1]]);
    expect(uuids(hits)).toEqual(['newest-7', 'middle-4', 'middle-3', 'middle-2', 'oldest-0']);
    expect(messages(hits).map((m) => m.score)).toEqual([0, 0, 0, 0, 0]);
    expect(await literal('raid 5', 'assistant')).toEqual([]);
  });

  it('gives a session with many matches one place, and the answer at most 50 sessions', async () => {
    put('many', Array.from({ length: 70 }, () => 'raid 5'));
    const ones = Array.from({ length: 53 }, (_, n) => `one${n}`);
    putMany('ones', ones.slice(0, 48), ['raid 5']);
    await app.reindex();
    const hits = await literal('raid 5');
    expect(new Set(hits.map((h) => h.sessionId)).size).toBe(49);
    expect(hits).toHaveLength(49);
    expect(hits[0]).toMatchObject({ sessionId: 'many', messageUuid: 'many-69', matchCount: 70 });

    putMany('more', ones.slice(48), ['raid 5']);
    await app.reindex();
    expect(await literal('raid 5')).toHaveLength(50);
  });
});

describe('the stop words of a ranked query', () => {
  it('find nothing, although other words have the same stem', async () => {
    // `ts` stems to the stop word `t`, and `ins` to `in`.
    put('stems', ['src/app_2.ts has the ins']);
    put('dont', ["don't panic"]);
    await app.reindex();

    for (const q of ["don't", 'don’t', 'in the don']) expect(await sessionsFor(q), q).toEqual(['dont']);
    for (const q of ['t', 'in', 'in the', "'t", '?!…']) expect(await sessionsFor(q), q).toEqual([]);
    expect(await sessionsFor('ts')).toEqual(['stems']);
  });
});

describe('the terms of a query', () => {
  it('are those that the indexer writes for the same words', async () => {
    const { indexedWordsSql } = await import('../src/db/search-index.js');
    const { queryTerms, termsOfWords } = await import('../src/db/search-query.js');
    const { getConnection, sqlString } = await import('../src/db/duckdb.js');
    const { wordsSql } = await import('../src/db/search-words.js');
    const conn = await getConnection();
    const text = `The THE thé don't ins ts t s Deploying deployed naïve cafe\u0301s İnfo v2.10 Straße новый но\u0301вы\u0438\u0306 ёлка и сессий
      使用deploy部署 한국어 ${'한국어'.normalize('NFD')} \u0301 \u0301\u0302 ガ \u30ab\u3099 42º Ωmega`;
    const wordRows = `SELECT DISTINCT unnest(${wordsSql(sqlString(text))}) AS word`;
    const words = (await app.rows(wordRows)).map((r) => String(r.word));
    const indexed = new Map((await app.rows(indexedWordsSql(wordRows))).map((r) => [String(r.word), String(r.term)]));

    const found = await termsOfWords(conn, [...words, "o'clock"]);
    expect(found.get("o'clock")).toBe("o'clock");
    found.delete("o'clock");
    expect([...found].sort()).toEqual([...indexed].sort());
    for (const word of ['The', 'THE', 'thé', 't', 's', '\u0301']) expect(found.has(word), word).toBe(false);
    const { terms } = await queryTerms(conn, text);
    expect([...terms].sort()).toEqual([...new Set(indexed.values())].sort());
    expect((await queryTerms(conn, 'the ?! \u0301')).terms).toEqual([]);
  });
});

describe('a ranked query in any script', () => {
  /** Writes one session per text, with the text's key as its id. */
  async function index(texts: Record<string, string>): Promise<void> {
    for (const [session, text] of Object.entries(texts)) put(session, [text]);
    await app.reindex();
  }

  it.each([
    ['новый', 'новая', 'нового', 'новые', 'НОВЫЙ', 'новы\u0438\u0306', 'НОВЫ\u0418\u0306'],
    ['сессия', 'сессий', 'сессии', 'СЕССИЙ', 'сесси\u0438\u0306'],
    ['ёлка', 'елка', 'Ёлки', '\u0435\u0308лку', 'ЕЛКОЙ'],
  ])('finds every form of the Russian word %s by every other', async (...forms) => {
    await index({ ...Object.fromEntries(forms.map((form, n) => [`f${n}`, `вот ${form}, да`])), other: 'иное слово' });
    for (const q of forms) expect(await sessionsFor(q), q).toEqual(forms.map((_, n) => `f${n}`));
  });

  it('keeps "й" apart from "и"', async () => {
    await index({ composed: 'йод', decomposed: '\u0438\u0306од', upper: '\u0418\u0306ОД', other: 'иод' });
    for (const q of ['йод', 'ЙОД', '\u0438\u0306од']) {
      expect(await sessionsFor(q), q).toEqual(['composed', 'decomposed', 'upper']);
    }
    expect(await sessionsFor('иод')).toEqual(['other']);
  });

  it('finds Latin words and numbers that another script touches', async () => {
    await index({
      han: '使用deploy部署', hangul: 'deploy를', cyrillic: 'наdeployили', kana: 'デプロイdeployを', decomposed: '\u0438\u0306deploy\u0438\u0306',
      number: '错误404页面', numberInCyrillic: 'ошибка404я', longer: '使用redeploy2部署 1404页',
    });
    expect(await sessionsFor('deploy')).toEqual(['cyrillic', 'decomposed', 'han', 'hangul', 'kana']);
    expect(await sessionsFor('404')).toEqual(['number', 'numberInCyrillic']);
    expect(await sessionsFor('redeploy2')).toEqual(['longer']);
  });

  it('finds each Chinese and Japanese character on its own', async () => {
    await index({ han: '我们部署了deploy服务', kana: 'これはサーバです', rare: '𠮷野家', other: '使用' });
    for (const q of ['部署', '署', '服']) expect(await sessionsFor(q), q).toEqual(['han']);
    for (const q of ['サーバ', 'サ', 'で']) expect(await sessionsFor(q), q).toEqual(['kana']);
    for (const q of ['𠮷', '野']) expect(await sessionsFor(q), q).toEqual(['rare']);
    expect(await sessionsFor('海')).toEqual([]);
  });

  it('keeps every Latin letter inside its word', async () => {
    await index({ german: 'Die Straße', danish: 'København', polish: 'Łódź', pieces: 'stra e k benhavn' });
    for (const q of ['Straße', 'STRAßE', 'straße']) expect(await sessionsFor(q), q).toEqual(['german']);
    expect(await sessionsFor('københavn')).toEqual(['danish']);
    expect(await sessionsFor('łódź')).toEqual(['polish']);
    for (const q of ['stra', 'benhavn']) expect(await sessionsFor(q), q).toEqual(['pieces']);
  });

  it('finds the words of other scripts, whole and in every case', async () => {
    const words: Record<string, string> = {
      greek: 'Ελλάδα', hebrew: 'שלום', arabic: 'مرحبا', hangul: '한국어', thai: 'ภาษาไทย', hindi: 'हिन्दी', georgian: 'საქართველო', armenian: 'Հայաստան',
    };
    await index(Object.fromEntries(Object.entries(words).map(([script, word]) => [script, `deploy, ${word}! x${word}`])));
    for (const [script, word] of Object.entries(words)) {
      for (const q of [word, word.normalize('NFD'), word.toUpperCase()]) expect(await sessionsFor(q), q).toEqual([script]);
    }
  });

  it('with a digit needs the words of every script', async () => {
    await index({ both: 'ошибка 404 на странице', number: 'error 404', word: 'ошибка 500' });
    const { searchSessions } = await import('../src/data/sessions/search.js');
    const hits = (await searchSessions('ошибки 404', 'all', undefined, undefined, 'plain')).map((r) => r.sessionId);
    expect(hits[0]).toBe('both');
    expect(hits.slice(1).sort()).toEqual(['number', 'word']);
  });
});

describe('the snippet of a ranked hit', () => {
  const filler = (chars: number): string => 'lorem ipsum '.repeat(Math.ceil(chars / 12)).slice(0, chars - 1) + ' ';
  const unmarked = (html: string): string =>
    html.replace(/<\/?mark>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const marks = (html: string): string[] => [...html.matchAll(/<mark>(.*?)<\/mark>/gsu)].map((m) => m[1]!);

  /** The html snippets by message, after a check that the plain ones show the same window. */
  async function snippetsFor(q: string): Promise<Record<string, string>> {
    const { registerRoutes } = await import('../src/routes/index.js');
    const server = Fastify();
    await registerRoutes(server);
    const search = async (format: string): Promise<Record<string, string>> => {
      const res = await server.inject({ method: 'GET', url: `/api/search?${new URLSearchParams({ q, format })}` });
      return Object.fromEntries(messages(res.json().sessions).map((m) => [m.messageUuid, m.snippet]));
    };
    const html = await search('html');
    const plain = await search('plain');
    await server.close();
    expect(plain, q).toEqual(Object.fromEntries(Object.entries(html).map(([uuid, s]) => [uuid, unmarked(s)])));
    return html;
  }

  it('shows a match in the middle of a long message, whatever punctuation or stop word the query has', async () => {
    put('s', [`the other task. ${filler(1_000)}see issue 222. ${filler(1_000)}`]);
    await app.reindex();
    for (const q of ['222', '222?', '#222', 'the 222']) {
      const snippet = (await snippetsFor(q))['s-0']!;
      expect(snippet, q).toContain('see issue <mark>222</mark>. lorem');
      expect(marks(snippet), q).toEqual(['222']);
    }
  });

  it('marks the words that the index matched, and nothing else', async () => {
    const cases: [q: string, text: string, expected: string][] = [
      ['running', 'I run, she runs; Running a rerun, runny', 'I <mark>run</mark>, she <mark>runs</mark>; <mark>Running</mark> a rerun, runny'],
      ['the deploy', 'the other deploying of the redeploy', 'the other <mark>deploying</mark> of the redeploy'],
      ["don't", "don't open app.ts", "<mark>don</mark>'t open app.ts"],
      ['222', '1222 2220 x222 v222 (222) #222', '1222 2220 x222 v222 (<mark>222</mark>) #<mark>222</mark>'],
      ['cafe', '<b>Café</b> & cafe\u0301s, cafeteria', '&lt;b&gt;<mark>Café</mark>&lt;/b&gt; &amp; <mark>cafe\u0301s</mark>, cafeteria'],
      ['CAFÉ', 'İİ 👩‍💻cafe🚀 naïve cafe', 'İİ 👩‍💻<mark>cafe</mark>🚀 naïve <mark>cafe</mark>'],
      ['info 7', 'для İNFO7 İnfo мир7мир', 'для İNFO7 <mark>İnfo</mark> мир<mark>7</mark>мир'],
      [
        'новый',
        '🚀НОВЫЙ, но\u0301вы\u0438\u0306; <нового> обновый новость deploy',
        '🚀<mark>НОВЫЙ</mark>, <mark>но\u0301вы\u0438\u0306</mark>; &lt;<mark>нового</mark>&gt; обновый новость deploy',
      ],
      ['сесси\u0438\u0306', 'сессии и сессий', '<mark>сессии</mark> и <mark>сессий</mark>'],
      ['елка', 'Ёлка \u0435\u0308лка елка палка', '<mark>Ёлка</mark> <mark>\u0435\u0308лка</mark> <mark>елка</mark> палка'],
      ['deploy', '使用deploy部署 deploy를 redeploy를', '使用<mark>deploy</mark>部署 <mark>deploy</mark>를 redeploy를'],
      ['部署', '使用deploy部署𠮷部', '使用deploy<mark>部</mark><mark>署</mark>𠮷<mark>部</mark>'],
      ['ガ', 'ガス \u30ab\u3099ス', '<mark>ガ</mark>ス <mark>\u30ab\u3099</mark>ス'],
      ['42 deploy', '42º, 42ⁿ and 142ª deployª', '<mark>42</mark>º, <mark>42</mark>ⁿ and 142ª <mark>deploy</mark>ª'],
      ['метр', '5 метр², ½метра ①', '5 <mark>метр</mark>², ½<mark>метра</mark> ①'],
      ['ƏHALİSİ', 'əhalisi, Əhalisi, halisi', '<mark>əhalisi</mark>, <mark>Əhalisi</mark>, halisi'],
      ['straße', 'Die Straße, stra e', 'Die <mark>Straße</mark>, stra e'],
      ['한국어', `한국어 ${'한국어'.normalize('NFD')} 한국`, `<mark>한국어</mark> <mark>${'한국어'.normalize('NFD')}</mark> 한국`],
    ];
    cases.forEach(([, text], n) => put(`s${n}`, [text]));
    await app.reindex();
    for (const [n, [q, , expected]] of cases.entries()) expect((await snippetsFor(q))[`s${n}-0`], q).toBe(expected);
  });

  it('marks the words in every message of a session', async () => {
    put('s', ['raid <raid>', 'the disk & a raid', 'one more disk in the rack']);
    await app.reindex();
    expect(await snippetsFor('raid disks')).toEqual({
      's-0': '<mark>raid</mark> &lt;<mark>raid</mark>&gt;',
      's-1': 'the <mark>disk</mark> &amp; a <mark>raid</mark>',
      's-2': 'one more <mark>disk</mark> in the rack',
    });
  });

  it('is the first window with the most different words of the query', async () => {
    put('s', [`api notes. api. ${filler(1_000)}GET /api/v2 one ${filler(1_000)}GET /api/v2 two ${filler(1_000)}`]);
    await app.reindex();
    const snippet = (await snippetsFor('/api/v2'))['s-0']!;
    expect(snippet).toContain('GET /<mark>api</mark>/<mark>v2</mark> one');
    expect(marks(snippet)).toEqual(['api', 'v2']);
  });

  it('counts the words on both sides of the match that the window is cut around', async () => {
    put('s', [`${filler(1_000)}quokka ${filler(90)}numbat ${filler(210)}wombat ${filler(1_000)}`]);
    await app.reindex();
    expect(marks((await snippetsFor('quokka numbat wombat'))['s-0']!)).toEqual(['quokka', 'numbat', 'wombat']);
  });

  it('never marks a piece of a word that the window cuts, wherever the cut falls', async () => {
    const cut = 'redeployer ';
    // Each message moves both cuts by one character; the text before the match changes length when it is lowercased.
    for (let n = 0; n < cut.length; n += 1) {
      put(`s${n}`, [`${'İ🚀e\u0301 '.repeat(50)}${cut.repeat(30)}${'-'.repeat(n)} deploy ${'-'.repeat(n)}${cut.repeat(60)}`]);
    }
    await app.reindex();
    const snippets = Object.values(await snippetsFor('deploy'));
    expect(snippets).toHaveLength(cut.length);
    for (const s of snippets) {
      expect(s).toMatch(/^….* <mark>deploy<\/mark> .*…$/su);
      expect(marks(s)).toEqual(['deploy']);
    }
  });
});

describe('the snippet of a long text in another script', () => {
  it('shows and marks the match at its place, in composed and in decomposed text', async () => {
    const { searchSessions } = await import('../src/data/sessions/search.js');
    const forms = ['NFC', 'NFD'] as const;
    // The words around the match end in the query's word, so a cut one could be taken for it.
    const around = '🚀обновый ёж '.repeat(100);
    for (const form of forms) put(form, [`${around}(новый)使用 ${around}`.normalize(form)]);
    await app.reindex();
    const snippets = async (format: 'html' | 'plain') =>
      new Map((await searchSessions('новая', 'all', undefined, undefined, format)).map((hit) => [hit.sessionId, hit.snippet]));

    const [htmls, plains] = [await snippets('html'), await snippets('plain')];
    for (const form of forms) {
      const html = htmls.get(form)!;
      expect(html, form).toContain(`обновый ёж (<mark>новый</mark>)使用 🚀обновый`.normalize(form));
      expect(html.match(/<mark>/g), form).toHaveLength(1);
      expect(html, form).toMatch(/^….*…$/su);
      expect(plains.get(form), form).toBe(html.replace(/<\/?mark>/g, ''));
    }
  });
});

describe('scores', () => {
  const QUERIES = [
    'deploy', 'deploying servers', 'the deploy', 'the', 'café', 'CAFE naïve', 'deploy deploy', 'server, (error)!',
    'error 404', 'error 404?', '404 nowhere9', 'the 404', 'v2.10.3', 'src/app_2.ts', "don't", 'привет', '???', 'nosuchword',
  ];
  let copies = 0;

  // match_bm25 ranks a copy, because an index over `events` itself is what the app removes.
  async function expectSameAsExtension(): Promise<void> {
    const { queryTerms, searchScoresSql } = await import('../src/db/search-query.js');
    const { getConnection, sqlString } = await import('../src/db/duckdb.js');
    const copy = `parity_${++copies}`;
    await app.run(`CREATE TABLE ${copy} AS SELECT doc_id, text_content FROM events`);
    // The Cyrillic words here are the same after either stemmer, so the extension can hold every word of the data.
    await app.run(`PRAGMA create_fts_index('${copy}', 'doc_id', 'text_content', ignore='[^a-z0-9а-я]+')`);

    const matched = new Set<string>();
    for (const q of QUERIES) {
      const { terms } = await queryTerms(await getConnection(), q);
      for (const everyTerm of [false, true]) {
        const scores = async (sql: string) =>
          new Map((await app.rows(`SELECT doc_id::VARCHAR AS doc, score FROM (${sql})`)).map((r) => [String(r.doc), Number(r.score)]));
        const theirs = await scores(`
          SELECT * FROM (
            SELECT doc_id, fts_main_${copy}.match_bm25(doc_id, ${sqlString(q)}${everyTerm ? ', conjunctive := true' : ''}) AS score
            FROM ${copy}
          ) WHERE score IS NOT NULL`);
        const ours = await scores(`SELECT * FROM (${searchScoresSql(terms)}) ${everyTerm ? `WHERE bit_count(terms) = ${terms.length}` : ''}`);
        const label = `${q} (${everyTerm ? 'every term' : 'any term'})`;
        expect([...ours.keys()].sort(), label).toEqual([...theirs.keys()].sort());
        for (const [doc, score] of theirs) expect(Math.abs(ours.get(doc)! - score), label).toBeLessThan(1e-9);
        if (theirs.size > 0) matched.add(label);
      }
    }
    for (const q of ['deploying servers', 'CAFE naïve', 'error 404']) {
      expect(matched).toContain(`${q} (any term)`);
      expect(matched).toContain(`${q} (every term)`);
    }
  }

  it('equal match_bm25 of the fts extension, also after documents changed and went', async () => {
    put('words', [
      'deploy the server', 'Deploying servers deployed deploy DEPLOY deploy', 'the and of a', '', '   ', '?!... --- ***',
      'Un café naïve à la crème', 'cafe society', 'error: 404 (not found) in src/app_2.ts', 'error 500, then error 404; error!',
      "don't panic, v2.10.3 is out", 'привет мир', `a long one ${'filler words here '.repeat(40)} server`,
    ]);
    put('more', ['server error', 'nothing to see', 'error 404 on deploy']);
    await app.reindex();
    expect(await app.rows(`SELECT count(*) AS n FROM events WHERE coalesce(text_content, '') = ''`)).not.toEqual([{ n: 0 }]);
    await expectSameAsExtension();

    put('words', ['deploy the café server', 'naïve cafe', '', 'error 404 while deploying servers']);
    rmSync(file('more'));
    await app.reindex();
    await expectSameAsExtension();
  });
});

describe('an update that stopped halfway', () => {
  it('is completed by the first pass of a new process, with no file changed', async () => {
    put('s', ['bilby alpha alpha', 'bilby beta', 'bilby gamma', 'bilby delta']);
    await app.reindex();
    const whole = await indexRows();
    expect(whole[0]).toHaveLength(4);

    await app.run(`UPDATE search_docs SET text_hash = NULL WHERE doc_id IN (${docOf('s-0')}, ${docOf('s-1')})`);
    await app.run(`DELETE FROM search_terms WHERE doc_id = ${docOf('s-0')}`);
    await app.run(`DELETE FROM search_docs WHERE doc_id = ${docOf('s-2')}`);
    expect(await indexRows()).not.toEqual(whole);

    await restart();
    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(await indexRows()).toEqual(whole);
  });

  it('is repaired wherever it stopped and whatever happened to the text since', async () => {
    const { updateSearchIndex } = await import('../src/data/indexing/search-index.js');
    const { getConnection } = await import('../src/db/duckdb.js');
    const { queryTerms, searchScoresSql } = await import('../src/db/search-query.js');
    const conn = await getConnection();
    const { terms } = await queryTerms(conn, 'bilby alpha beta gamma zeta');

    put('s', ['bilby alpha alpha', 'bilby beta', 'bilby gamma', 'bilby delta epsilon']);
    await app.reindex();
    await app.run('CREATE TABLE old_events AS SELECT * FROM events');
    const restore = async (): Promise<void> => {
      await app.run('DELETE FROM events');
      await app.run('INSERT INTO events SELECT * FROM old_events');
    };
    const change = async (): Promise<void> => {
      await app.run(`UPDATE events SET text_content = 'bilby zeta' WHERE uuid = 's-0'`);
      await app.run(`UPDATE events SET text_content = '' WHERE uuid = 's-1'`);
      await app.run(`DELETE FROM events WHERE uuid = 's-2'`);
      await app.run(`
        INSERT INTO events
        SELECT * REPLACE ('s-new' AS uuid, hash('s-new') AS doc_id, 'bilby theta' AS text_content)
        FROM old_events WHERE uuid = 's-3'`);
    };
    const since: Record<string, () => Promise<void>> = {
      'nothing changed': async () => {},
      'the rows were deleted': () => app.run(`DELETE FROM events WHERE uuid <> 's-3'`),
      'the texts were emptied': () => app.run(`UPDATE events SET text_content = '' WHERE uuid <> 's-3'`),
      'the old texts came back': restore,
    };
    const state = async (): Promise<string> =>
      JSON.stringify([
        await indexRows(),
        await app.rows(`
          SELECT doc_id::VARCHAR AS doc, round(score, 9) AS score
          FROM (${searchScoresSql(terms)}) ORDER BY ALL`),
      ]);

    /** Fails the n-th statement on the shared connection; false when the update has fewer. */
    const stopsAt = async (n: number): Promise<boolean> => {
      let count = 0;
      const failing = {
        run: (sql: string) => {
          count += 1;
          if (count === n) throw new Error('injected write failure');
          return conn.run(sql);
        },
      } as unknown as DuckDBConnection;
      try {
        await updateSearchIndex(failing);
      } catch (err) {
        expect(String(err)).toContain('injected write failure');
      }
      return count >= n;
    };

    const wrong: string[] = [];
    const rebuilt = new Map<string, string>();
    let writes = 0;
    for (let more = true; more; writes += 1) {
      for (const [what, happen] of Object.entries(since)) {
        await restore();
        await updateSearchIndex(conn);
        await change();
        more = await stopsAt(writes + 1);
        if (!more) break;
        await happen();
        await updateSearchIndex(conn);
        const repaired = await state();
        if (!rebuilt.has(what)) {
          await app.run('DELETE FROM search_docs');
          await app.run('DELETE FROM search_terms');
          await updateSearchIndex(conn);
          rebuilt.set(what, await state());
        }
        if (repaired !== rebuilt.get(what)) wrong.push(`stopped at write ${writes + 1}, then ${what}`);
      }
    }
    expect(writes).toBeGreaterThan(3);
    expect(wrong).toEqual([]);
  });
});

describe('the ready state', () => {
  it('comes with the sessions, while the first build of the search index still runs and when it fails', async () => {
    put('s', ['quoll text']);
    const seen: unknown[] = [];
    const failBuild = async (): Promise<void> => {
      const { getLoaderConnection } = await import('../src/db/duckdb.js');
      const loader = await getLoaderConnection();
      const run = loader.run.bind(loader);
      loader.run = async (sql) => {
        if (!sql.includes('search_docs')) return run(sql);
        seen.push([app.isIndexReady(), await app.rows('SELECT id FROM sessions')]);
        loader.run = run;
        throw new Error('injected build failure');
      };
    };

    // The second round finds no changed file, as after an upgrade.
    for (const round of [1, 2]) {
      await restart();
      expect(app.isIndexReady()).toBe(false);
      await failBuild();
      await expect(app.reindex()).rejects.toThrow('injected build failure');
      expect(seen).toHaveLength(round);
      expect(seen.at(-1)).toEqual([true, [{ id: 's' }]]);
      expect(app.isIndexReady()).toBe(true);
    }
    await app.reindex();
    expect(await sessionsFor('quoll')).toEqual(['s']);
  });
});

describe('an index the previous version wrote', () => {
  it('keeps its rows and is searchable after the first pass, with no transcript read again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put('old', ['potoroo in the old index']);
    await app.reindex();
    await writeOldSearchIndex(app);
    // A row that is read again loses this mark.
    await app.run(`UPDATE events SET tool_names = 'Marked'`);
    const events = await app.rows('SELECT * FROM events ORDER BY uuid');
    const files = await app.rows('SELECT * FROM files');
    expect(files[0]!.indexed_at).not.toBeNull();

    await restart();
    expect(await app.rows('SELECT * FROM files')).toEqual(files);
    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(app.hasOutdatedFiles()).toBe(false);
    expect(await sessionsFor('potoroo')).toEqual(['old']);
    expect(await app.rows('SELECT * FROM events ORDER BY uuid')).toEqual(events);
    expect(await app.rows('SELECT * FROM files')).toEqual(files);
    expect(await app.rows(OLD_SEARCH_SCHEMA)).toEqual([]);
  });
});

describe('POST /api/reindex while a pass runs', () => {
  it('starts another pass, which finds a file written after the running one looked', async () => {
    let looked = false;
    let arrived = (): void => {};
    const requestArrived = new Promise<void>((resolve) => (arrived = resolve));
    await restart((connectors) => {
      const claude = connectors.find((c) => c.id === 'claude-code')!;
      const discover = claude.discover.bind(claude);
      claude.discover = (...args) => {
        const found = discover(...args);
        if (!looked) put('late', ['dunnart arrives late']);
        looked = true;
        return found;
      };
      // Holds the first pass until the request is in its handler.
      claude.prepare = async () => {
        await requestArrived;
        await tick();
      };
    });
    const { registerRoutes } = await import('../src/routes/index.js');
    const server = Fastify();
    server.addHook('preHandler', async () => arrived());
    await registerRoutes(server);
    await server.ready();
    put('early', ['dunnart was here']);

    const running = app.reindex();
    const response = await server.inject({ method: 'POST', url: '/api/reindex' });
    await server.close();
    expect(await running).toMatchObject({ reindexed: 1 });
    expect(response.json()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await sessionsFor('dunnart')).toEqual(['early', 'late']);
  });
});

describe('an index with only ASCII words', () => {
  // The newest text and the two others are written in different slices, as one of them is longer than a slice.
  const TEXTS = ['bilby старый deploys', `${'-'.repeat(2_100_000)} bilby большой`, 'bilby новый café'];

  /** Gives the index the rows that the version before the words of every script wrote. */
  async function writeAsciiIndex(): Promise<void> {
    await app.run('DELETE FROM search_docs');
    await app.run('DELETE FROM search_terms');
    await app.run(`
      INSERT INTO search_terms (term, doc_id, tf)
      SELECT stem(word, 'porter'), doc_id, count(*) FROM (
        SELECT doc_id, unnest(regexp_extract_all(lower(strip_accents(text_content)), '[a-z0-9]+')) AS word FROM events
      )
      WHERE word NOT IN (SELECT word FROM search_stop_words)
      GROUP BY ALL`);
    await app.run(`
      INSERT INTO search_docs (doc_id, text_hash, len)
      SELECT doc_id, hash(text_content), (SELECT sum(tf) FROM search_terms t WHERE t.doc_id = e.doc_id) FROM events e`);
  }

  async function messagesFor(q: string): Promise<string[]> {
    const { searchSessions } = await import('../src/data/sessions/search.js');
    return uuids(await searchSessions(q, 'all', undefined, undefined, 'plain')).sort();
  }

  it('serves searches, and is written again by the first pass with no transcript read', async () => {
    put('s', TEXTS);
    await app.reindex();
    const whole = await indexRows();
    await writeAsciiIndex();
    // A row that is read again loses this mark.
    await app.run(`UPDATE events SET tool_names = 'Marked'`);
    const events = await app.rows('SELECT * FROM events ORDER BY uuid');
    const files = await app.rows('SELECT * FROM files');

    await restart();
    expect(await messagesFor('bilby')).toEqual(['s-0', 's-1', 's-2']);
    expect(await messagesFor('cafe')).toEqual(['s-2']);
    expect(await messagesFor('новая')).toEqual([]);

    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(await messagesFor('bilby')).toEqual(['s-0', 's-1', 's-2']);
    expect(await messagesFor('новая')).toEqual(['s-2']);
    expect(await messagesFor('старого')).toEqual(['s-0']);
    expect(await indexRows()).toEqual(whole);
    expect(await app.rows('SELECT * FROM events ORDER BY uuid')).toEqual(events);
    expect(await app.rows('SELECT * FROM files')).toEqual(files);
  });

  it('serves the rows that a stopped rewrite left, and the next update completes it', async () => {
    const { updateSearchIndex } = await import('../src/data/indexing/search-index.js');
    const { getConnection } = await import('../src/db/duckdb.js');
    const conn = await getConnection();
    put('s', TEXTS);
    await app.reindex();
    const whole = await indexRows();
    await writeAsciiIndex();
    for (const table of ['search_docs', 'search_terms']) await app.run(`CREATE TABLE ascii_${table} AS FROM ${table}`);

    let halfway = 0;
    for (let n = 1, stopped = true; stopped; n++) {
      for (const table of ['search_docs', 'search_terms']) {
        await app.run(`DELETE FROM ${table}`);
        await app.run(`INSERT INTO ${table} FROM ascii_${table}`);
      }
      let count = 0;
      const failing = {
        run: (sql: string) => {
          count += 1;
          if (count === n) throw new Error('injected write failure');
          return conn.run(sql);
        },
      } as unknown as DuckDBConnection;
      await updateSearchIndex(failing).catch((err: unknown) => expect(String(err)).toContain('injected write failure'));
      stopped = count >= n;

      const old = await app.rows(`
        SELECT e.uuid FROM events e JOIN search_docs d USING (doc_id) WHERE d.text_hash = hash(e.text_content) ORDER BY e.uuid`);
      const found = await messagesFor('bilby');
      for (const { uuid } of old) expect(found, `stopped at write ${n}`).toContain(uuid);
      if (old.length > 0 && old.length < TEXTS.length) halfway += 1;

      await updateSearchIndex(conn);
      expect(await indexRows(), `stopped at write ${n}`).toEqual(whole);
    }
    expect(halfway).toBeGreaterThan(0);
  });
});
