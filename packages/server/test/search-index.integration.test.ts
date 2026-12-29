import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import Fastify from 'fastify';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, tick, type App, type Row } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-search-index-'));
let work = '';
let worlds = 0;
let app: App;

const file = (session: string): string => join(work, 'projects', 'enc-proj', `${session}.jsonl`);

/** Writes a session with one user turn per text; the n-th turn keeps its uuid when the file is written again. */
function put(session: string, texts: string[], uuids = session): void {
  writeFileSync(
    file(session),
    jsonl(
      texts.map((text, n) => ({
        sessionId: session, cwd: '/tmp/proj', isSidechain: false, type: 'user', uuid: `${uuids}-${n}`, parentUuid: null,
        timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
        message: { role: 'user', content: text },
      })),
    ),
  );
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

describe('a ranked query with a digit', () => {
  it('needs each of its words, but no punctuation around them and no stop word', async () => {
    put('all', ['the fix for issue 222 is in api/v2, released as v0.34.0 today']);
    put('some', ['the api of v0 has no issue']);
    await app.reindex();

    const found = ['222', 'api/v2', 'v0.34.0', '#222', '222?', '/api/v2', 'v0.34.0.', 'the 222', '222 of the api', '(the #222)'];
    for (const q of found) expect(await sessionsFor(q), q).toEqual(['all']);
    for (const q of ['#223', '/api/v3', 'v0.34.1.', 'the 222 nosuchword', '#222 nosuchword']) {
      expect(await sessionsFor(q), q).toEqual([]);
    }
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
      const hits = res.json().sessions as { messageUuid: string; snippet: string }[];
      return Object.fromEntries(hits.map((h) => [h.messageUuid, h.snippet]));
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

  it.each([
    ['running', 'I run, she runs; Running a rerun, runny', 'I <mark>run</mark>, she <mark>runs</mark>; <mark>Running</mark> a rerun, runny'],
    ['the deploy', 'the other deploying of the redeploy', 'the other <mark>deploying</mark> of the redeploy'],
    ['222', '1222 2220 x222 v222 (222) #222', '1222 2220 x222 v222 (<mark>222</mark>) #<mark>222</mark>'],
    ['cafe', '<b>Café</b> & cafe\u0301s, cafeteria', '&lt;b&gt;<mark>Café</mark>&lt;/b&gt; &amp; <mark>cafe\u0301s</mark>, cafeteria'],
    ['CAFÉ', 'İİ 👩‍💻cafe🚀 naïve cafe', 'İİ 👩‍💻<mark>cafe</mark>🚀 naïve <mark>cafe</mark>'],
    ['info 7', 'для İNFO7 İnfo мир7мир', 'для İNFO7 <mark>İnfo</mark> мир<mark>7</mark>мир'],
  ])('marks for %j the words that the index matched, and nothing else', async (q, text, expected) => {
    put('s', [text]);
    await app.reindex();
    expect(await snippetsFor(q)).toEqual({ 's-0': expected });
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
    put('s', Array.from({ length: cut.length }, (_, n) =>
      `${'İ🚀e\u0301 '.repeat(50)}${cut.repeat(30)}${'-'.repeat(n)} deploy ${'-'.repeat(n)}${cut.repeat(60)}`));
    await app.reindex();
    const snippets = Object.values(await snippetsFor('deploy'));
    expect(snippets).toHaveLength(cut.length);
    for (const s of snippets) {
      expect(s).toMatch(/^….* <mark>deploy<\/mark> .*…$/su);
      expect(marks(s)).toEqual(['deploy']);
    }
  });
});

describe('scores', () => {
  const QUERIES = [
    'deploy', 'deploying servers', 'the deploy', 'the', 'café', 'CAFE naïve', 'deploy deploy', 'server, (error)!',
    'error 404', 'error 404?', '404 nowhere9', 'the 404', 'v2.10.3', 'src/app_2.ts', "don't", 'привет', '???', 'nosuchword',
  ];
  // match_bm25 counts stop words and the empty words around punctuation as terms, so with every term required it misses
  // texts for these queries. Ours must score them as the words that the index holds.
  const INDEXED_WORDS: Record<string, string> = {
    'the deploy': 'deploy', 'server, (error)!': 'server error', 'error 404?': 'error 404', 'the 404': '404', "don't": 'don',
  };
  let copies = 0;

  // match_bm25 ranks a copy, because an index over `events` itself is what the app removes.
  async function expectSameAsExtension(): Promise<void> {
    const { searchScoresSql } = await import('../src/db/search-index.js');
    const { sqlString } = await import('../src/db/duckdb.js');
    const copy = `parity_${++copies}`;
    await app.run(`CREATE TABLE ${copy} AS SELECT doc_id, text_content FROM events`);
    await app.run(`PRAGMA create_fts_index('${copy}', 'doc_id', 'text_content', ignore='[^a-z0-9]+')`);

    const matched = new Set<string>();
    for (const q of QUERIES) {
      for (const everyTerm of [false, true]) {
        const scores = async (sql: string) =>
          new Map((await app.rows(`SELECT doc_id::VARCHAR AS doc, score FROM (${sql})`)).map((r) => [String(r.doc), Number(r.score)]));
        const expected = everyTerm ? (INDEXED_WORDS[q] ?? q) : q;
        const theirs = await scores(`
          SELECT * FROM (
            SELECT doc_id, fts_main_${copy}.match_bm25(doc_id, ${sqlString(expected)}${everyTerm ? ', conjunctive := true' : ''}) AS score
            FROM ${copy}
          ) WHERE score IS NOT NULL`);
        const ours = await scores(searchScoresSql(sqlString(q), everyTerm));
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
  it.each([
    ['the next update', async () => {
      const { updateSearchIndex } = await import('../src/data/indexing/search-index.js');
      const { getConnection } = await import('../src/db/duckdb.js');
      await updateSearchIndex(await getConnection());
    }],
    ['the first pass of a new process, with no file changed', async () => {
      await restart();
      expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    }],
  ])('is completed by %s', async (_, complete) => {
    put('s', ['bilby alpha alpha', 'bilby beta', 'bilby gamma', 'bilby delta']);
    await app.reindex();
    const whole = await indexRows();
    expect(whole[0]).toHaveLength(4);

    await app.run(`UPDATE search_docs SET text_hash = NULL WHERE doc_id IN (${docOf('s-0')}, ${docOf('s-1')})`);
    await app.run(`DELETE FROM search_terms WHERE doc_id = ${docOf('s-0')}`);
    await app.run(`DELETE FROM search_docs WHERE doc_id = ${docOf('s-2')}`);
    expect(await indexRows()).not.toEqual(whole);

    await complete();
    expect(await indexRows()).toEqual(whole);
  });

  it('is repaired wherever it stopped and whatever happened to the text since', async () => {
    const { updateSearchIndex } = await import('../src/data/indexing/search-index.js');
    const { getConnection } = await import('../src/db/duckdb.js');
    const { searchScoresSql } = await import('../src/db/search-index.js');
    const conn = await getConnection();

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
          FROM (${searchScoresSql(`'bilby alpha beta gamma zeta'`, false)}) ORDER BY ALL`),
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
        await app.run('DELETE FROM search_docs');
        await app.run('DELETE FROM search_terms');
        await updateSearchIndex(conn);
        if (repaired !== (await state())) wrong.push(`stopped at write ${writes + 1}, then ${what}`);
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
  const OLD_SCHEMA = `SELECT schema_name FROM duckdb_schemas() WHERE schema_name = 'fts_main_events'`;
  const writeOldIndex = async (): Promise<void> => {
    for (const table of ['search_docs', 'search_terms', 'search_stop_words']) await app.run(`DROP TABLE ${table}`);
    await app.run(`PRAGMA create_fts_index('events', 'doc_id', 'text_content', ignore='[^a-z0-9]+', overwrite=1)`);
    await app.run(`INSERT INTO meta (key, value) VALUES ('fts_stale', '1')`);
    await app.run('CHECKPOINT');
    expect(await app.rows(OLD_SCHEMA)).toHaveLength(1);
  };

  it('keeps its rows and is searchable after the first pass, with no transcript read again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put('old', ['potoroo in the old index']);
    await app.reindex();
    await writeOldIndex();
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
    expect(await app.rows(OLD_SCHEMA)).toEqual([]);
  });

  // Windows does not let the open database be copied.
  it.skipIf(process.platform === 'win32')('opens with all its rows after a kill at any point of the removal of its search index', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    put('old', ['potoroo one', 'potoroo two']);
    await app.reindex();
    await writeOldIndex();
    const events = await app.rows('SELECT * FROM events ORDER BY uuid');
    const { DUCKDB_EXTENSION_DIR } = await import('../src/config.js');
    const { closeConnection, sqlString } = await import('../src/db/duckdb.js');
    const { prepareSearchIndex } = await import('../src/db/search-index.js');
    await closeConnection();

    // A killed process leaves the files as they are after its last statement, so a copy of them stands for the kill.
    const db = process.env.DUCKDB_PATH!;
    const kills: string[] = [];
    const instance = await DuckDBInstance.create(db);
    const conn = await instance.connect();
    await conn.run(`SET extension_directory = ${sqlString(DUCKDB_EXTENSION_DIR)}`);
    await conn.run('LOAD fts');
    await conn.run(`ATTACH ':memory:' AS stage`);
    const copying = {
      run: async (sql: string) => {
        const result = await conn.run(sql);
        const wal = existsSync(`${db}.wal`) ? statSync(`${db}.wal`).size : 0;
        const kill = join(work, `kill-${wal}`);
        if (wal > 0 && !kills.includes(kill)) {
          copyFileSync(db, kill);
          copyFileSync(`${db}.wal`, `${kill}.wal`);
          kills.push(kill);
        }
        return result;
      },
    } as unknown as DuckDBConnection;
    await prepareSearchIndex(copying, 'stage');
    conn.disconnectSync();
    instance.closeSync();

    expect(kills.length).toBeGreaterThan(1);
    for (const kill of kills) {
      rmSync(`${db}.wal`, { force: true });
      copyFileSync(kill, db);
      copyFileSync(`${kill}.wal`, `${db}.wal`);
      expect(await app.rows('SELECT * FROM events ORDER BY uuid'), kill).toEqual(events);
      expect(await app.rows(OLD_SCHEMA), kill).toEqual([]);
      await closeConnection();
    }
    expect(warn).not.toHaveBeenCalled();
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
