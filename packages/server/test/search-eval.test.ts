import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Episode, type SearchCall, isReformulated, mayHoldSearch, readEpisodes, shellWords } from '../perf/search-eval/calls.js';
import type { Hit } from '../perf/search-eval/hits.js';
import { matching, shownSessions, withRelated } from '../perf/search-eval/rank.js';

const SELF = 'searching-session';
let dir: string;
let ids = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'search-eval-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function transcript(lines: string[]): string {
  const file = join(dir, `${ids++}.jsonl`);
  writeFileSync(file, lines.join('\n'));
  return file;
}

const at = (minute: number, second = 0): string => new Date(Date.UTC(2026, 0, 1, 10, minute, second)).toISOString();
const tool = (name: string, input: unknown, ts = at(0), id = `toolu_${ids++}`): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: SELF,
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
const bash = (command: string, ts?: string): string => tool('Bash', { command }, ts);
const search = (query: string, ts?: string, id?: string): string => tool('mcp__plugin_x__search_transcripts', { query }, ts, id);
const open = (sessionId: string, ts?: string): string => tool('mcp__plugin_x__get_session', { sessionId }, ts);

/** One line of an assistant message, which Claude Code splits into one line per call. */
const sent = (messageId: string, query: string, id: string): string => {
  const row = JSON.parse(search(query, at(0), id));
  return JSON.stringify({ ...row, message: { ...row.message, id: messageId } });
};
const answer = (id: string, content: unknown = '1 match', isError = false): string =>
  JSON.stringify({
    type: 'user',
    sessionId: SELF,
    timestamp: at(0),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }] },
  });
const BUILDING = [{ type: 'text', text: 'The claudescope index is still building — retry in a few seconds.' }];

const episodesOf = (...lines: string[]): Promise<Episode[]> => readEpisodes(transcript(lines), new Set());
const callsOf = async (...lines: string[]): Promise<SearchCall[]> => (await episodesOf(...lines)).flatMap((e) => e.calls);
const queriesOf = async (...lines: string[]): Promise<string[]> => (await callsOf(...lines)).map((c) => c.query);
const grouped = (episodes: Episode[]): string[][] => episodes.map((e) => e.calls.map((c) => c.query));

describe('shellWords', () => {
  it.each<[string, string[]]>([
    [`'it'\\''s' "a \\"b\\" \\$c \\d"`, ["it's", 'a "b" $c \\d']],
    [`pre'mid dle'"post" two\\ words ''`, ['premid dlepost', 'two words', '']],
    [`'$HOME; | &' x`, ['$HOME; | &', 'x']],
    [`"a; b | c" d; e`, ['a; b | c', 'd']],
    ['a|b', ['a']],
    ['a && b', ['a']],
    ['a\nb', ['a']],
    ['a 2>&1', ['a']],
    ['a 2>/dev/null | head', ['a']],
    ['a 2 > out', ['a', '2']],
    ['a v2>out', ['a', 'v2']],
    ["a # what's next", ['a']],
    ['a#1 #2', ['a#1']],
    ["'a' \\\n  --limit 5", ['a', '--limit', '5']],
  ])('splits %j', (command, words) => {
    expect(shellWords(command)).toEqual(words);
  });

  it.each(['$q', '"a $q"', '"$(cat f)"', '`cat f`', '"a `b`"'])('is null when %s needs expansion', (command) => {
    expect(shellWords(command)).toBeNull();
  });

  it('ignores an expansion that belongs to the next command', () => {
    expect(shellWords('a; echo $q')).toEqual(['a']);
  });
});

describe('readEpisodes: which calls are searches', () => {
  it('reads every search of one command with its flags', async () => {
    const command = `cd x && claudescope search 'one 1' --role user --project p --limit 5 2>&1 | head; claudescope search --literal "two"`;
    expect(await callsOf(bash(command))).toMatchObject([
      { query: 'one 1', literal: false, role: 'user', project: 'p', limit: 5 },
      { query: 'two', literal: true, limit: 20 },
    ]);
  });

  it('reads a search that goes on after a line continuation', async () => {
    expect(await callsOf(bash("claudescope search \\\n  'lock' \\\n  --limit 5"))).toMatchObject([{ query: 'lock', limit: 5 }]);
  });

  it('reads flag values after an equals sign', async () => {
    const command = `claudescope search --limit=5 --project=a=b 'k=v'; claudescope search m --scope=memory`;
    expect(await callsOf(bash(command))).toMatchObject([{ query: 'k=v', project: 'a=b', limit: 5 }]);
  });

  it('reads a search whose output goes to a file that the shell expands', async () => {
    expect(await queriesOf(bash(`claudescope search 'lock' > "$OUT"`))).toEqual(['lock']);
  });

  it('reads the MCP input and its default limit', async () => {
    const input = { query: 'x', literal: true, role: 'user', project: 'p', limit: 3 };
    expect(await callsOf(tool('mcp__a__search_transcripts', input), search('y'))).toMatchObject([
      input,
      { query: 'y', literal: false, limit: 20 },
    ]);
  });

  it('leaves out memory-only searches, but not those of all scopes', async () => {
    const mcp = (query: string, scope: string): string => tool('mcp__a__search_transcripts', { query, scope });
    expect(
      await queriesOf(
        mcp('m1', 'memory'),
        mcp('all1', 'all'),
        bash('claudescope search m2 --scope memory'),
        bash('claudescope search all2 --scope all'),
      ),
    ).toEqual(['all1', 'all2']);
  });

  it.each([
    'claudescope search "$q"',
    'claudescope search "<query>"',
    "claudescope search '{}'",
    'echo claudescope search foo',
    'grep -rn "claudescope search foo" docs',
    'git commit -m "docs: explain the search\n\nclaudescope search foo\nfinds a session"',
    "cat > notes.md <<'DOC'\nclaudescope search foo\nDOC",
  ])('finds no search in %j', async (command) => {
    expect(await queriesOf(bash(command))).toEqual([]);
  });

  it('skips malformed lines and keeps what follows them', async () => {
    const cut = search('cut').slice(0, -5);
    expect(await queriesOf(search('before'), cut, '', search('after'))).toEqual(['before', 'after']);
  });

  it('skips a call without an input', async () => {
    const noInput = tool('mcp__a__search_transcripts', null);
    expect(await queriesOf(search('before'), noInput, search('after'))).toEqual(['before', 'after']);
  });

  it('counts a call copied into another transcript once', async () => {
    const seen = new Set<string>();
    const copied = search('copied', at(0), 'toolu_copied');
    expect(grouped(await readEpisodes(transcript([copied]), seen))).toEqual([['copied']]);
    expect(grouped(await readEpisodes(transcript([copied, search('own', at(1))]), seen))).toEqual([['own']]);
  });
});

describe('readEpisodes: episodes', () => {
  it('starts a new episode only at the first search after a read', async () => {
    const episodes = await episodesOf(
      search('a', at(0)),
      search('b', at(1)),
      open('s1', at(2)),
      bash('claudescope session s2 --tail 5', at(3)),
      open('s1', at(4)),
      search('c', at(5)),
      open('s1', at(6)),
    );
    expect(grouped(episodes)).toEqual([['a', 'b'], ['c']]);
    expect(episodes.map((e) => e.opened.map((o) => o.sessionId))).toEqual([['s1', 's2'], ['s1']]);
  });

  it('starts a new episode only after more than 15 minutes', async () => {
    expect(grouped(await episodesOf(search('a', at(0)), search('b', at(15)), search('c', at(30, 1))))).toEqual([['a', 'b'], ['c']]);
  });

  it('does not count the searching session as opened', async () => {
    const [episode] = await episodesOf(search('a', at(0)), open(SELF, at(1)), open('s1', at(2)));
    expect(episode!.opened.map((o) => o.sessionId)).toEqual(['s1']);
  });

  it('does not count a read without a sessionId as opened', async () => {
    const [episode] = await episodesOf(search('a', at(0)), tool('mcp__other__get_session', { id: 'x' }, at(1)), open('s1', at(2)));
    expect(episode!.opened.map((o) => o.sessionId)).toEqual(['s1']);
  });

  it('ignores a session read before any search', async () => {
    const episodes = await episodesOf(open('s0', at(0)), search('a', at(1)));
    expect(episodes.map((e) => e.opened)).toEqual([[]]);
  });
});

describe('failed calls and reformulations', () => {
  it('marks refused calls and those that met a building index, and keeps them in the episode', async () => {
    const calls = await callsOf(
      sent('m1', 'refused', 't1'),
      sent('m1', 'building', 't2'),
      sent('m1', 'plain', 't3'),
      answer('t2', BUILDING),
      answer('t1', 'denied', true),
      answer('t3', BUILDING[0]!.text),
      sent('m2', 'good', 't4'),
      answer('t4'),
    );
    expect(calls.map((c) => [c.query, c.failed ?? false])).toEqual([
      ['refused', true],
      ['building', true],
      ['plain', true],
      ['good', false],
    ]);
  });

  it.each<[string, boolean, string[]]>([
    ['another query in a later message', true, [sent('m1', 'a', 't1'), answer('t1'), sent('m2', 'b', 't2'), answer('t2')]],
    ['parallel calls of one message', false, [sent('m1', 'a', 't1'), sent('m1', 'b', 't2'), answer('t1'), answer('t2')]],
    ['a retry of the same query', false, [sent('m1', 'a', 't1'), answer('t1'), sent('m2', 'a', 't2'), answer('t2')]],
    [
      'a retry of one of two parallel queries',
      false,
      [sent('m1', 'a', 't1'), sent('m1', 'b', 't2'), answer('t1'), answer('t2'), sent('m2', 'a', 't3'), answer('t3')],
    ],
    ['another query after a failed call', false, [sent('m1', 'a', 't1'), answer('t1', 'denied', true), sent('m2', 'b', 't2'), answer('t2')]],
    ['another query that failed', false, [sent('m1', 'a', 't1'), answer('t1'), sent('m2', 'b', 't2'), answer('t2', BUILDING)]],
    ['another query that got no answer', false, [sent('m1', 'a', 't1'), answer('t1'), sent('m2', 'b', 't2')]],
    [
      'another query once a failed call was retried',
      true,
      [sent('m1', 'a', 't1'), answer('t1', BUILDING), sent('m2', 'a', 't2'), answer('t2'), sent('m3', 'b', 't3'), answer('t3')],
    ],
  ])('%s: reformulated is %s', async (_case, expected, lines) => {
    const episodes = await episodesOf(...lines);
    expect(episodes).toHaveLength(1);
    expect(isReformulated(episodes[0]!)).toBe(expected);
  });
});

describe('mayHoldSearch', () => {
  const CHUNK = 4 << 20;

  it.each(['mcp__a__search_transcripts', 'claudescope search'])('finds %s wherever the chunk ends inside it', async (mark) => {
    for (const before of [1, Math.floor(mark.length / 2), mark.length - 1]) {
      expect(await mayHoldSearch(transcript([`${'x'.repeat(CHUNK - before)}${mark}${'x'.repeat(50)}`]))).toBe(true);
    }
  });

  it('is false without a search', async () => {
    expect(await mayHoldSearch(transcript([open('s1'), bash('claudescope session s1')]))).toBe(false);
  });
});

describe('rank', () => {
  const hit = (sessionId: string, terms: string[] = []): Hit => ({ sessionId, score: 1, exact: false, terms });
  const call = (query: string, literal = false): SearchCall => ({ id: 'c', ts: at(0), query, literal, limit: 20 });

  it('filters or reorders only ranked queries with a digit', () => {
    const terms = ['error', '42'];
    const hits = [hit('part1', ['42']), hit('full1', terms), hit('part2', ['error']), hit('full2', terms)];
    const order = (c: SearchCall, match: 'every' | 'every-first'): string[] => matching(c, hits, terms, match).map((h) => h.sessionId);
    expect(order(call('error 42'), 'every')).toEqual(['full1', 'full2']);
    expect(order(call('error 42'), 'every-first')).toEqual(['full1', 'full2', 'part1', 'part2']);
    for (const c of [call('error text'), call('error 42', true)]) {
      expect(order(c, 'every')).toEqual(['part1', 'full1', 'part2', 'full2']);
      expect(order(c, 'every-first')).toEqual(['part1', 'full1', 'part2', 'full2']);
    }
  });

  it('lets repeated sessions use up room only when messages fill the answer', () => {
    const hits = ['a', 'a', 'b', 'c'].map((id) => hit(id));
    expect(shownSessions(hits, [], 'message', 3)).toEqual(['a', 'b']);
    expect(shownSessions(hits, [], 'session', 3)).toEqual(['a', 'b', 'c']);
  });

  it('shows at most 50 messages', () => {
    const hits = Array.from({ length: 60 }, (_, i) => hit(`s${i}`));
    expect(shownSessions(hits, [], 'message', 100)).toHaveLength(50);
  });

  it('adds related sessions without passing the limit, repeating one or moving the first three', () => {
    const shown = ['a', 'b', 'c', 'd', 'e', 'f'];
    const related = ['b', 'x', 'x', 'f', 'y', 'z'];
    for (let limit = 1; limit <= 12; limit++) {
      for (let count = 0; count <= shown.length; count++) {
        const first = shown.slice(0, count);
        const result = withRelated(first, related, limit);
        expect(result.length).toBeLessThanOrEqual(limit);
        expect(new Set(result).size, `${count} shown, limit ${limit}: ${result.join()}`).toBe(result.length);
        expect(result.slice(0, 3)).toEqual([...first, ...result.slice(count)].slice(0, Math.min(3, limit)));
      }
    }
  });
});
