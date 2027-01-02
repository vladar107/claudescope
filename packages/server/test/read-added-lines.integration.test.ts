import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, reload, type App, type Row } from './index-upgrade-fixture.js';
import { mirrorRoot, writeMirrorMachine } from './mirror-fixture.js';
import { jsonl, ts } from './helpers.js';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-added-'));
const M1 = randomUUID();

let app: App;
let fresh: App | null = null;
let work = '';
let worlds = 0;
let clock = 0;
let revision = 1;
/** What DuckDB read since the last pass began: the name of a transcript, or the uuids or types of the added lines. */
let reads: (string | string[])[] = [];
let whileReading: () => void = () => {};

const file = (name: string, machine?: string): string =>
  join(machine ? mirrorRoot(join(work, 'home', 'mirror'), machine, 'claude-code') : join(work, 'projects'), 'enc-proj', `${name}.jsonl`);
const cacheDir = (): string => join(work, 'home', 'cache', 'claude-code');
const cached = (): string[] => (existsSync(cacheDir()) ? readdirSync(cacheDir()) : []);

function touch(path: string): void {
  clock += 1;
  utimesSync(path, 1000 + clock, 1000 + clock);
}
function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  touch(path);
}
const put = (path: string, rows: unknown[]): void => write(path, jsonl(rows));
function append(path: string, content: string | Buffer): void {
  appendFileSync(path, content);
  touch(path);
}
const grow = (path: string, ...rows: unknown[]): void => append(path, jsonl(rows));

interface Turn { edit?: string; call?: string; out?: number; text?: string; extra?: object }
const reply = (sessionId: string, uuid: string, { edit, call = `msg-${uuid}`, out = 5, text = `reply ${uuid}`, extra }: Turn = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'assistant', uuid, parentUuid: null, timestamp: ts(clock++ % 60),
  message: {
    role: 'assistant', id: call, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: out },
    content: [edit ? { type: 'tool_use', id: `call-${uuid}`, name: 'Edit', input: { file_path: edit, old_string: 'one', new_string: 'one\ntwo' } } : { type: 'text', text }],
  },
  ...extra,
});
const prompt = (sessionId: string, uuid: string, text: string, extra: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'user', uuid, parentUuid: null, timestamp: ts(clock++ % 60), message: { role: 'user', content: text }, ...extra,
});
const queued = (sessionId: string, uuid: string, text: unknown, attachment: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'attachment', uuid, parentUuid: null, timestamp: ts(0), attachment: { type: 'queued_command', prompt: text, ...attachment },
});
const title = (aiTitle: string, sessionId = 'a'): object => ({ type: 'ai-title', sessionId, aiTitle });
const custom = (customTitle: string): object => ({ type: 'custom-title', sessionId: 'a', customTitle });
const pr = (n: number): object => ({ type: 'pr-link', sessionId: 'a', prNumber: n, prRepository: 'acme/app', prUrl: `https://github.com/acme/app/pull/${n}`, timestamp: ts(9) });

const patch = (connectors: readonly AgentConnector[]): void => {
  const c = connectors.find(({ id }) => id === 'claude-code')!;
  c.indexRevision += revision - 1;
  const transcript = c.transcriptSql!.bind(c);
  c.transcriptSql = (path) => {
    const added = path.startsWith(cacheDir());
    const lines = (): string[] => readFileSync(path, 'utf8').split('\n').flatMap((l) => {
      try {
        const row = JSON.parse(l) as { uuid?: string; type: string };
        return [row.uuid ?? row.type];
      } catch {
        return [];
      }
    });
    reads.push(added ? lines() : path.slice(path.lastIndexOf('enc-proj') + 9, -'.jsonl'.length));
    whileReading();
    return transcript(path);
  };
};

async function start(): Promise<void> {
  put(file('other'), [prompt('other', 'o-1', 'unrelated')]);
  app = await bootApp(600_000, patch);
  await app.reindex();
}
async function restart(): Promise<void> {
  await app.close();
  app = await bootApp(600_000, patch);
}

// Where a transcript was read to is no content of the index, and an empty list of project links means none.
const contentsOf = async (a: App): Promise<Record<string, Row[]>> => {
  const { meta, read_positions: _, ...tables } = await a.contents();
  return { ...tables, meta: meta!.filter((r) => !(r.key === 'project_links' && r.value === '[]') && !String(r.key).startsWith('index_revision')) };
};
async function freshBuild(): Promise<Record<string, Row[]>> {
  if (!fresh) {
    const { DUCKDB_PATH } = process.env;
    process.env.DUCKDB_PATH = join(work, 'fresh.duckdb');
    fresh = await bootApp(0);
    process.env.DUCKDB_PATH = DUCKDB_PATH;
  }
  await fresh.rebuildIndex();
  return contentsOf(fresh);
}

/** Runs a pass and checks what DuckDB read in it. */
async function passReads(...expected: (string | string[])[]): Promise<void> {
  reads = [];
  await app.reindex();
  expect(reads).toEqual(expected);
  expect(cached()).toEqual([]);
}
/** The same, and checks that the index equals a fresh build. */
async function pass(...expected: (string | string[])[]): Promise<void> {
  await passReads(...expected);
  expect(await contentsOf(app)).toEqual(await freshBuild());
}
const uuidsOf = async (session: string): Promise<unknown[]> =>
  (await app.rows(`SELECT uuid FROM events WHERE session_id = '${session}' ORDER BY uuid`)).map((r) => r.uuid);

beforeEach(() => {
  work = join(root, `w${++worlds}`);
  process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
  process.env.CLAUDESCOPE_HOME = join(work, 'home');
  process.env.DUCKDB_PATH = join(work, 'index.duckdb');
  reads = [];
  revision = 1;
  whileReading = () => {};
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await fresh?.close();
  fresh = null;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('a transcript that only grew', () => {
  it('is read from where the last load ended, also after a restart', async () => {
    put(file('a'), [title('Same title'), pr(7), prompt('a', 'a-1', 'first words'), reply('a', 'a-2', { call: 'split', out: 3 })]);
    await start();
    expect(reads).toEqual(expect.arrayContaining(['a', 'other']));

    grow(file('a'), title('Same title'), pr(7), reply('a', 'a-3', { call: 'split', out: 9, edit: '/tmp/proj/a.ts' }));
    await pass(['ai-title', 'pr-link', 'a-3']);
    expect(await app.rows(`SELECT title, pr_url, output_tokens FROM sessions WHERE id = 'a'`)).toEqual([
      { title: 'Same title', pr_url: 'https://github.com/acme/app/pull/7', output_tokens: 9 },
    ]);

    await restart();
    grow(file('a'), reply('a', 'a-4', { extra: { forkedFrom: { sessionId: 'z', messageUuid: 'z-1' } } }));
    await pass(['a-4']);

    grow(file('a'), reply('b', 'b-1', { edit: '/tmp/proj/b.ts' }));
    await pass(['b-1']);
  });

  it('has the prompts that were typed while the agent worked, and its title from the first one', async () => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    await start();
    grow(file('a'), queued('a', 'q-1', 'sharpen the compass'), queued('a', 'q-none', null), { ...queued('a', 'q-text', 'x'), attachment: 'x' });
    await pass(['q-1', 'q-none', 'q-text']);
    grow(file('a'), queued('a', 'q-background', 'earlier words', { forwardedIntent: {} }), queued('a', 'q-2', [{ type: 'text', text: 'and the needle' }]), reply('a', 'a-2'));
    await pass(['q-background', 'q-2', 'a-2']);
    expect(await app.rows(`SELECT uuid, role, text_content FROM events WHERE session_id = 'a' AND role = 'user' ORDER BY uuid`)).toEqual([
      { uuid: 'q-1', role: 'user', text_content: 'sharpen the compass' }, { uuid: 'q-2', role: 'user', text_content: 'and the needle' },
    ]);
    expect(await app.rows(`SELECT title, message_count FROM sessions WHERE id = 'a'`)).toEqual([{ title: 'sharpen the compass', message_count: 4 }]);
  });

  it('keeps a line that is repeated with the same uuid, as a full read does', async () => {
    const line = reply('a', 'a-1');
    put(file('a'), [line]);
    await start();
    grow(file('a'), line, reply('a', 'a-2'));
    await passReads(['a-1', 'a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-1', 'a-2']);
    const [index, built] = [await contentsOf(app), await freshBuild()];
    for (const table of ['events', 'sessions', 'files']) expect(index[table]).toEqual(built[table]);
  });

  it('updates the size of its session when only lines without an event were added, or none', async () => {
    put(file('a'), [prompt('a', 'a-1', 'no billed call')]);
    await start();
    grow(file('a'), { type: 'file-history-snapshot', messageId: 'x', snapshot: {} });
    await pass(['file-history-snapshot']);
    expect(await app.rows(`SELECT size_bytes FROM sessions WHERE id = 'a'`)).toEqual([{ size_bytes: readFileSync(file('a')).length }]);
    touch(file('a'));
    await pass([]);
    append(file('a'), '{"type":"user","uu\n\n\0\0\0\n' + jsonl([reply('a', 'a-2')]));
    await pass(['a-2']);
  });

  it('was empty before', async () => {
    write(file('a'), '');
    await start();
    grow(file('a'), prompt('a', 'a-1', 'first words'), title('A title'));
    await app.reindex();
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    expect(await app.rows(`SELECT title, message_count FROM sessions WHERE id = 'a'`)).toEqual([{ title: 'A title', message_count: 2 }]);
  });
});

describe('a last line that is not finished', () => {
  const [head, tail] = ((): [Buffer, Buffer] => {
    // Longer than the 1 MB pieces the file is read in, and cut inside a character.
    const line = Buffer.from(jsonl([reply('a', 'a-long', { text: `${'é'.repeat(900_000)} needle` })]));
    const cut = line.indexOf('é') + 1_200_001;
    return [line.subarray(0, cut), line.subarray(cut)];
  })();

  it('is indexed once, when it is complete', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    append(file('a'), Buffer.concat([Buffer.from(jsonl([reply('a', 'a-2')])), head]));
    await pass(['a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2']);
    append(file('a'), Buffer.concat([tail, Buffer.from(jsonl([reply('a', 'a-3')]))]));
    await pass(['a-long', 'a-3']);
    expect(await app.rows(`SELECT uuid, length(text_content) AS n FROM events WHERE session_id = 'a' ORDER BY uuid`)).toEqual([
      { uuid: 'a-1', n: 9 }, { uuid: 'a-2', n: 9 }, { uuid: 'a-3', n: 9 }, { uuid: 'a-long', n: 900_007 },
    ]);
  });

  it('is indexed once, when it was there at the first load', async () => {
    write(file('a'), Buffer.concat([Buffer.from(jsonl([reply('a', 'a-1')])), head]));
    await start();
    expect(await uuidsOf('a')).toEqual(['a-1']);
    append(file('a'), tail);
    await app.reindex();
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2', 'a-long']);
  });

  it('is read with the whole file when only its newline is missing', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    append(file('a'), jsonl([reply('a', 'a-2')]).trimEnd());
    await pass('a');
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2']);
    append(file('a'), '\n' + jsonl([reply('a', 'a-3')]));
    await pass('a');
    grow(file('a'), reply('a', 'a-4'));
    await pass(['a-4']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2', 'a-3', 'a-4']);
  });
});

describe('a transcript is read in full', () => {
  const lines = (): string[] => readFileSync(file('a'), 'utf8').split('\n').slice(0, -1);
  const replaceSecond = (): string => [lines()[0], lines()[1]!.replaceAll('a-1', 'a-X'), ...lines().slice(2), ''].join('\n');
  const setRate = (input: number): void => {
    const path = join(work, 'home', 'pricing.json');
    const pricing = JSON.parse(readFileSync(new URL('../pricing.json', import.meta.url), 'utf8')) as { models: Record<string, object> };
    pricing.models['claude-opus-4-8'] = { input, output: 3, cacheWrite: 0, cacheRead: 0 };
    writeFileSync(path, JSON.stringify(pricing));
    touch(path);
  };
  const more = (): object => reply('a', 'a-9');

  // A read of the added lines first is allowed where only their content tells that they are not enough.
  it.each<[string, () => void | Promise<void>, string[]?]>([
    ['it was rewritten', () => put(file('a'), [prompt('a', 'b-1', 'other words'), reply('a', 'b-2'), reply('a', 'b-3'), reply('a', 'b-4'), reply('a', 'b-5'), title('A title'), pr(7)])],
    ['it was cut off', () => { truncateSync(file('a'), Buffer.byteLength(lines().slice(0, 3).join('\n')) + 1); touch(file('a')); }],
    ['it was cut off and grew past its old end', () => {
      write(file('a'), lines().slice(0, 3).join('\n') + '\n' + jsonl([reply('a', 'a-long', { text: 'x'.repeat(5_000) }), more()]));
    }],
    ['an earlier line was replaced by one of the same length', () => write(file('a'), replaceSecond())],
    ['an earlier line was replaced by one of the same length and lines were added', () => write(file('a'), replaceSecond() + jsonl([more()]))],
    ['the title changed', () => grow(file('a'), title('New title')), ['ai-title']],
    ['a custom title arrived', () => grow(file('a'), more(), custom('My name')), ['a-9', 'custom-title']],
    ['another PR link arrived', () => grow(file('a'), pr(8)), ['pr-link']],
    ['a smaller PR link arrived', () => grow(file('a'), pr(6), more()), ['pr-link', 'a-9']],
    ['a compaction mark arrived', () => grow(file('a'), { type: 'system', subtype: 'compact_boundary', sessionId: 'a', uuid: 'c-1', isSidechain: false, timestamp: ts(9), compactMetadata: { trigger: 'auto', preTokens: 100 } }), ['c-1']],
    ['a compaction summary arrived', () => grow(file('a'), prompt('a', 'c-2', 'summary', { isCompactSummary: true })), ['c-2']],
    ['the rate of its model changed', () => { setRate(77); grow(file('a'), more()); }],
    ['another version of the app loaded it', async () => {
      grow(file('a'), title('New title'));
      await app.run(`UPDATE files SET mtime_ms = ${(1000 + clock) * 1000}, size_bytes = ${readFileSync(file('a')).length} WHERE session_id = 'a'`);
      await app.run(`UPDATE titles SET title = 'New title' WHERE session_id = 'a'`);
      grow(file('a'), more());
    }],
    ['another version of the app stopped after deleting its events', async () => {
      await app.run(`DELETE FROM events WHERE session_id = 'a'`);
      grow(file('a'), more());
    }],
  ])('when %s', async (_, change, tried) => {
    put(file('a'), [title('A title'), prompt('a', 'a-1', 'words of a-1'), reply('a', 'a-2'), pr(7)]);
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass(['a-3']);

    await change();
    await pass(...(tried ? [tried] : []), 'a');
    grow(file('a'), reply('a', 'a-10'));
    await pass(['a-10']);
  });

  it('when a custom title is cleared, which brings the earlier title back', async () => {
    put(file('a'), [title('Auto title'), prompt('a', 'a-1', 'words'), custom('My name')]);
    await start();
    const shown = (): Promise<Row[]> => app.rows(`SELECT title FROM sessions WHERE id = 'a'`);
    grow(file('a'), title('My name'), reply('a', 'a-2'));
    await pass(['ai-title', 'a-2']);
    grow(file('a'), title('Auto title'));
    await pass(['ai-title'], 'a');
    expect(await shown()).toEqual([{ title: 'My name' }]);
    grow(file('a'), custom(''));
    await pass(['custom-title'], 'a');
    expect(await shown()).toEqual([{ title: 'Auto title' }]);
  });

  it.each([
    ['grew', (path: string) => grow(path, reply('a', 'a-2'))],
    ['had a line replaced', (path: string) => write(path, readFileSync(path, 'utf8').replaceAll('a-1', 'a-X'))],
  ])('again when it %s while it was read', async (_, change) => {
    put(file('a'), [reply('a', 'a-1')]);
    whileReading = () => {
      if (reads.at(-1) !== 'a') return;
      whileReading = () => {};
      change(file('a'));
    };
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass('a');
    grow(file('a'), reply('a', 'a-4'));
    await pass(['a-4']);
  });

  it.each(['schema', 'connector revision'])('when a change of the %s marked it outdated, whether or not it grew', async (what) => {
    put(file('a'), [reply('a', 'a-1')]);
    put(file('b'), [reply('b', 'b-1')]);
    await start();
    grow(file('a'), reply('a', 'a-2'));
    grow(file('b'), reply('b', 'b-2'));
    reads = [];
    await app.reindex();
    expect(reads).toEqual(expect.arrayContaining([['a-2'], ['b-2']]));

    await app.run(`UPDATE events SET text_content = 'old rows'`);
    if (what === 'schema') await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    else revision = 2;
    await restart();
    grow(file('a'), reply('a', 'a-3'));
    reads = [];
    await app.reindex();
    expect(reads).toEqual(['a']);
    await reload(app);
    expect([...reads].sort()).toEqual(['a', 'b', 'other']);
    expect(await contentsOf(app)).toEqual(await freshBuild());
    grow(file('b'), reply('b', 'b-3'));
    await pass(['b-3']);
  });
});

describe('a session that another machine also has', () => {
  it('stays complete when its copies grow, displace each other and go', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const [local, remote] = [file('s'), file('s', M1)];
    put(remote, [title('Remote title', 's'), reply('s', 's-1'), reply('r', 'r-1')]);
    await start();
    grow(remote, reply('s', 's-2'));
    await pass(['s-2']);

    // The local copy takes the session from the remote one, which was read up to its end.
    put(local, [title('Local title', 's'), reply('s', 's-1')]);
    await pass('s');
    expect(await uuidsOf('s')).toEqual(['s-1']);
    grow(remote, reply('s', 's-3'), reply('r', 'r-2'));
    await pass('s');
    grow(remote, reply('r', 'r-3'));
    await pass('s');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-1', 'r-2', 'r-3']]);

    // Added lines take a session of the remote copy, or leave one to the local copy.
    grow(local, reply('r', 'r-local'));
    await pass(['r-local'], 's');
    put(file('t', M1), [reply('t', 't-1')]);
    await pass('t');
    grow(file('t', M1), reply('s', 's-late'));
    await pass(['s-late'], 't');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-local']]);

    rmSync(local);
    grow(remote, reply('s', 's-4'));
    await app.reindex();
    expect(await contentsOf(app)).toEqual(await freshBuild());
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1', 's-2', 's-3', 's-4', 's-late'], ['r-1', 'r-2', 'r-3']]);
  });
});

describe('a file that another one displaces in the pass that loaded it', () => {
  it('is read in full when it grows, and gets its session back', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const [local, remote] = [file('l'), file('r', M1)];
    put(local, [reply('l', 'l-1'), reply('s', 's-1')]);
    put(remote, [reply('r', 'r-1'), reply('s', 's-1'), reply('s', 's-2')]);
    await start();

    // As if the older version did not find session s in the local file. The remote file is newer, so it is reloaded first.
    await app.run(`DELETE FROM events WHERE session_id = 's'`);
    await app.run('DELETE FROM shadowed_sessions');
    await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    await restart();
    await app.reindex();
    await passReads('other', 'r', 'l');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-1']]);

    grow(remote, reply('r', 'r-2'));
    await pass('r');
    rmSync(local);
    await app.reindex();
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1', 's-2'], ['r-1', 'r-2']]);
    expect(await contentsOf(app)).toEqual(await freshBuild());
  });
});

describe('a load that stops halfway', () => {
  const saved = (): string => join(work, 'saved.duckdb');
  const run = DuckDBConnection.prototype.run;
  /** Lets `from` statements of the next pass through, and then the given number fail. Returns all it saw. */
  const failFrom = (from: number, count: number): string[] => {
    const seen: string[] = [];
    vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
      const at = seen.push(String(sql).trim()) - 1;
      if (at >= from && at < from + count) return Promise.reject(new Error('stopped'));
      return run.call(this, sql, ...rest);
    });
    return seen;
  };

  const leak = prompt('a', 'a-leak', `use ${githubToken()}`);
  const LOADS: [string, object[], (string | string[])[]][] = [
    ['added lines', [leak, reply('a', 'a-4', { edit: '/tmp/proj/a.ts' })], [['a-leak', 'a-4']]],
    ['the whole file', [title('New title'), pr(8), leak, reply('a', 'a-4', { edit: '/tmp/proj/a.ts' })], [['ai-title', 'pr-link', 'a-leak', 'a-4'], 'a']],
  ];

  /** Indexes a transcript and adds lines to it. `again` returns to that state, and `stops` are the statements to stop its load at. */
  async function grownTranscript(added: object[], expected: (string | string[])[]) {
    put(file('a'), [title('A title'), prompt('a', 'a-1', `the key is ${anthropicKey()}`), reply('a', 'a-2'), pr(7)]);
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass(['a-3']);
    await app.close();
    copyFileSync(process.env.DUCKDB_PATH!, saved());
    const [old, { mtime }] = [readFileSync(file('a')), statSync(file('a'))];
    const restoreOld = (): void => {
      writeFileSync(file('a'), old);
      utimesSync(file('a'), mtime, mtime);
    };
    grow(file('a'), ...added);
    const grown = readFileSync(file('a'));
    const again = async (): Promise<void> => {
      await app.close();
      copyFileSync(saved(), process.env.DUCKDB_PATH!);
      write(file('a'), grown);
      app = await bootApp(600_000, patch);
      reads = [];
    };

    await again();
    const statements = failFrom(0, 0);
    await app.reindex();
    vi.mocked(DuckDBConnection.prototype.run).mockRestore();
    expect(reads).toEqual(expected);
    const loading = statements.findIndex((s) => s.includes('FROM read_positions'));
    const loaded = statements.findIndex((s) => s.startsWith('INSERT OR REPLACE INTO read_positions'));
    // What only reads or stages leaves the index as it was. The statement after the last one is the first of the finalize.
    const writes = [...statements.keys()].filter(
      (n) => n > loading && n <= loaded && /^(INSERT|UPDATE|DELETE FROM (?!stage\.))/.test(statements[n]!),
    );
    expect(writes.at(-1)).toBe(loaded);
    return { again, restoreOld, statements, stops: [...writes, loaded + 1] };
  }

  it.each(LOADS)('at any write leaves no event missing or doubled, when it reads %s', async (_, added, expected) => {
    const { again, statements, stops } = await grownTranscript(added, expected);

    // Without the time of each file, which differs between the rounds.
    const withoutFiles = ({ files: _, secret_scans: scans, ...tables }: Record<string, Row[]>): Record<string, Row[]> => ({
      ...tables, secret_scans: scans!.map(({ mtime_ms: _, ...scan }) => scan),
    });
    const beforeLast = withoutFiles(await freshBuild());
    const last = reply('a', 'a-5');
    grow(file('a'), last);
    const complete = withoutFiles(await freshBuild());
    for (const at of stops) {
      for (const [how, count] of [['crash', Infinity], ['failure', 1]] as const) {
        await again();
        failFrom(at, count);
        await app.reindex().catch(() => {});
        vi.mocked(DuckDBConnection.prototype.run).mockRestore();
        expect(cached()).toEqual([]);
        if (how === 'crash') await restart();
        else {
          app.expireFailedLoadBackoffForTests();
          await app.reindex();
          expect(withoutFiles(await contentsOf(app)), `${how} at ${statements[at]}`).toEqual(beforeLast);
        }
        grow(file('a'), last);
        await app.reindex();
        await reload(app);
        expect(withoutFiles(await contentsOf(app)), `${how} at ${statements[at]}, then grown`).toEqual(complete);
      }
    }
  });

  it.each(LOADS)('at any write leaves nothing of the longer version once the old one is back with its old time, when it reads %s', async (_, added, expected) => {
    const { again, restoreOld, statements, stops } = await grownTranscript(added, expected);
    restoreOld();
    const old = await freshBuild();
    for (const at of stops) {
      for (const [how, count] of [['crash', Infinity], ['failure', 1]] as const) {
        await again();
        failFrom(at, count);
        await app.reindex().catch(() => {});
        vi.mocked(DuckDBConnection.prototype.run).mockRestore();
        expect(reads).toEqual(expected);
        restoreOld();
        if (how === 'crash') await restart();
        await app.reindex();
        expect(await contentsOf(app), `${how} at ${statements[at]}`).toEqual(old);
      }
    }
  });

  it('leaves added lines on disk after a crash only until the next pass', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    let name = '';
    whileReading = () => { name = cached()[0]!; };
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    writeFileSync(join(cacheDir(), name), jsonl([reply('a', 'a-2')]));
    await restart();
    await pass();
  });
});
