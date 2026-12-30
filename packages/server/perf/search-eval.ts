// Replays the searches that agents made in the past against variants of the search.
//   cp -R ~/.claudescope <copy> && npm run eval:search -- --home <copy> --out <dir> [--parity]
// The home must be a disposable copy, as opening it can change the index. Stop the daemon while you copy, or the
// database and its log may not match. <dir> gets queries and
// transcript text, so it must stay out of commits. --parity also compares the replay with the real search.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { Episode, SearchCall } from './search-eval/calls.js';
import type { Variant } from './search-eval/rank.js';

const { values } = parseArgs({ options: { home: { type: 'string' }, out: { type: 'string' }, parity: { type: 'boolean' } } });
if (!values.home || !values.out) throw new Error('usage: eval:search -- --home <copy of ~/.claudescope> --out <dir> [--parity]');
const home = realpathSync(resolve(values.home));
const out = resolve(values.out);
const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path);
// The agents and the app keep their data in the dot directories of the home, or where these variables say.
const owned = Object.entries(process.env).flatMap(([name, value]) => (/^(CLAUDESCOPE_HOME|\w+_(SESSIONS|PROJECTS|CONFIG|DATA|CLI)_DIR|ANTIGRAVITY_DIR)$/.test(name) && value ? [real(resolve(value))] : []));
for (const path of [home, real(out)]) {
  const inHome = relative(real(homedir()), path);
  if (/^\.[^.]/.test(inHome) || owned.some((dir) => (path + sep).startsWith(dir + sep))) throw new Error(`${path} belongs to an agent or to the running app`);
}
mkdirSync(out, { recursive: true, mode: 0o700 });
process.env.CLAUDESCOPE_HOME = home;
process.env.DUCKDB_PATH = join(home, 'index.duckdb');

const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');
const { searchLiteral, searchSessions } = await import('../src/data/sessions/search.js');
const { isReformulated, mayHoldSearch, readEpisodes } = await import('./search-eval/calls.js');
const { buildUnicodeIndex, messageHits, projectSessions, queryTerms } = await import('./search-eval/hits.js');
const { buildLinks, facetSessions, relatedSessions } = await import('./search-eval/links.js');
const { RELATED_SEEDS, facetsFirst, matching, shownSessions, withRelated } = await import('./search-eval/rank.js');

const VARIANTS: Variant[] = [
  { name: 'shipped', base: 'shipped', words: 'ascii', match: 'every', unit: 'message' },
  { name: 'shipped + sessions', base: 'shipped', words: 'ascii', match: 'every', unit: 'session' },
  { name: 'shipped + facets', base: 'shipped', words: 'ascii', match: 'every', unit: 'message', facets: true },
  { name: 'shipped + related', base: 'shipped', words: 'ascii', match: 'every', unit: 'message', related: true },
  { name: 'any term', base: 'shipped', words: 'ascii', match: 'any', unit: 'message' },
  { name: 'every term first', base: 'shipped', words: 'ascii', match: 'every-first', unit: 'message' },
  { name: 'unicode', base: 'shipped', words: 'unicode', match: 'every', unit: 'message' },
  { name: 'text fixes', base: 'shipped', words: 'unicode', match: 'every-first', unit: 'message' },
  { name: 'fixes + sessions', base: 'text fixes', words: 'unicode', match: 'every-first', unit: 'session' },
  { name: 'fixes + coverage', base: 'text fixes', words: 'unicode', match: 'every-first', unit: 'session-coverage' },
  { name: 'fixes + sessions + facets', base: 'fixes + sessions', words: 'unicode', match: 'every-first', unit: 'session', facets: true },
  { name: 'fixes + sessions + related', base: 'fixes + sessions', words: 'unicode', match: 'every-first', unit: 'session', related: true },
];
const READERS = 8;
const LIMITS = ['asked', 5, 10] as const;

interface Replayed {
  episode: Episode;
  call: SearchCall;
  index: number;
  relevant: Set<string>;
  shown: Map<string, string[]>;
  facet: boolean;
  /** A relevant session shares a file, a branch or a PR with one of the first results. */
  linked: boolean;
}

const conn = await getConnection();
await buildUnicodeIndex(conn);
await buildLinks(conn);
const sessionsOf = await projectSessions(conn);
if ((await queryRows(conn, 'SELECT 1 FROM sessions LIMIT 1')).length === 0) throw new Error('the copied index holds no sessions');
const known = new Set((await queryRows(conn, 'SELECT id FROM sessions')).map((r) => String(r.id)));

const episodes: Episode[] = [];
const seen = new Set<string>();
const files = await queryRows(
  conn,
  `SELECT DISTINCT e.file_path FROM events e JOIN sessions s ON s.id = e.session_id
   WHERE s.connector_id = 'claude-code' AND e.tool_use_count > 0 ORDER BY 1`,
);
const paths = files.map((f) => String(f.file_path)).filter((path) => existsSync(path));
const candidates = new Set<string>();
const queue = [...paths];
await Promise.all(
  Array.from({ length: READERS }, async () => {
    for (let path = queue.pop(); path; path = queue.pop()) if (await mayHoldSearch(path)) candidates.add(path);
  }),
);
for (const path of paths) if (candidates.has(path)) episodes.push(...(await readEpisodes(path, seen)));

// { "<episode id>": { "skip": true } | { "relevant": ["<session id>"] } }, written by whoever judged pool.json.
const labelsPath = join(out, 'labels.json');
const labels: Record<string, { skip?: boolean; relevant?: string[] }> = existsSync(labelsPath) ? JSON.parse(readFileSync(labelsPath, 'utf8')) : {};

async function checkParity(call: SearchCall): Promise<boolean> {
  const now = { ...call, ts: new Date(Date.now() + 864e5).toISOString(), project: undefined };
  const role = call.role === 'user' || call.role === 'assistant' ? call.role : 'all';
  const shipped = await (call.literal ? searchLiteral : searchSessions)(call.query, role, undefined, undefined, 'plain');
  const hits = matching(now, await messageHits(conn, now, null, 'ascii'), await queryTerms(conn, call.query, 'ascii'), 'every');
  return shipped.map((r) => r.sessionId).join() === hits.slice(0, 50).map((h) => h.sessionId).join();
}

const replayed: Replayed[] = [];
const dropped = { skipped: 0, failed: 0, 'of an unknown project': 0 };
let parity = 0;
let checked = 0;
for (const episode of episodes) {
  const label = labels[episode.id];
  // The agent also opened sessions that turned out to be of no use, so a judgement goes first.
  const relevant = new Set((label?.relevant ?? episode.opened.map((o) => o.sessionId)).filter((id) => known.has(id)));
  for (const [index, call] of episode.calls.entries()) {
    const inProject = call.project ? sessionsOf(call.project) : null;
    const drop = label?.skip ? 'skipped' : call.failed ? 'failed' : call.project && !inProject ? 'of an unknown project' : null;
    if (drop) {
      dropped[drop]++;
      continue;
    }
    const scoped = (ids: string[]): string[] => (inProject ? ids.filter((id) => inProject.includes(id)) : ids);
    const named = call.literal ? null : await facetSessions(conn, call);
    const facet = named && new Set(scoped([...named]));
    const shown = new Map<string, string[]>();
    const lists = new Map<string, { hits: Awaited<ReturnType<typeof messageHits>>; terms: string[] }>();
    for (const words of ['ascii', 'unicode'] as const) {
      lists.set(words, { hits: await messageHits(conn, call, inProject, words), terms: await queryTerms(conn, call.query, words) });
    }
    for (const v of VARIANTS) {
      const { hits, terms } = lists.get(v.words)!;
      let list = matching(call, hits, terms, v.match);
      if (v.facets) list = facetsFirst(list, facet);
      const related = v.related
        ? scoped(await relatedSessions(conn, shownSessions(list, terms, 'session', RELATED_SEEDS), call.ts))
        : [];
      for (const limit of LIMITS) {
        const n = limit === 'asked' ? call.limit : limit;
        let sessions = shownSessions(list, terms, v.unit, n);
        if (v.related && v.unit === 'message') {
          // Related sessions take the room of messages, or this variant would show more than the others.
          const places = Math.min(related.length, Math.max(1, Math.floor(n / 3)));
          const first = shownSessions(list, terms, v.unit, n - places);
          sessions = [...first, ...related.filter((id) => !first.includes(id)).slice(0, places)];
        } else if (v.related) sessions = withRelated(sessions, related, n);
        shown.set(`${v.name}@${limit}`, sessions);
      }
    }
    const seeds = shown.get('fixes + sessions@10')!.slice(0, RELATED_SEEDS);
    const linked = scoped(await relatedSessions(conn, seeds, call.ts)).some((id) => relevant.has(id));
    replayed.push({ episode, call, index, relevant, shown, facet: facet !== null && facet.size > 0, linked });
    if (values.parity) {
      checked++;
      if (await checkParity(call)) parity++;
    }
  }
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (x: number): string => `${(100 * x).toFixed(0)}%`.padStart(5);

// Resamples episodes, not calls: the calls of one episode look for the same thing.
function interval(rows: Replayed[], value: (r: Replayed) => number): string {
  const byEpisode = new Map<string, number[]>();
  for (const r of rows) byEpisode.set(r.episode.id, [...(byEpisode.get(r.episode.id) ?? []), value(r)]);
  const groups = [...byEpisode.values()];
  let state = 1;
  const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
  const means = Array.from({ length: 2000 }, () => mean(groups.flatMap(() => groups[Math.floor(random() * groups.length)]!))).sort((a, b) => a - b);
  return `[${pct(means[50]!).trim()}, ${pct(means[1949]!).trim()}]`;
}

const found = (r: Replayed, key: string): number => (r.shown.get(key)!.some((id) => r.relevant.has(id)) ? 1 : 0);

function report(title: string, rows: Replayed[]): void {
  console.log(`\n${title}: ${rows.length} calls in ${new Set(rows.map((r) => r.episode.id)).size} episodes`);
  console.log(`  ${'variant'.padEnd(28)} found@5  change from base       @asked  change from base       recall@5  MRR@5  sessions@5`);
  for (const { name, base } of VARIANTS) {
    const cells = ['5', 'asked'].map((limit) => {
      const change = (r: Replayed): number => found(r, `${name}@${limit}`) - found(r, `${base}@${limit}`);
      return `${pct(mean(rows.map((r) => found(r, `${name}@${limit}`))))}    ${`${pct(mean(rows.map(change)))} ${interval(rows, change)}`.padEnd(20)}`;
    });
    const at5 = (r: Replayed): string[] => r.shown.get(`${name}@5`)!;
    const recall = mean(rows.map((r) => at5(r).filter((id) => r.relevant.has(id)).length / Math.min(5, r.relevant.size)));
    const mrr = mean(rows.map((r) => found(r, `${name}@5`) && 1 / (1 + at5(r).findIndex((id) => r.relevant.has(id)))));
    console.log(`  ${name.padEnd(28)} ${cells.join('  ')}  ${pct(recall)}     ${mrr.toFixed(2)}   ${mean(rows.map((r) => at5(r).length)).toFixed(1)}`);
  }
}

const ranked = replayed.filter((r) => !r.call.literal);
const empty = (rows: Replayed[], name: string): string => `${rows.filter((r) => r.shown.get(`${name}@asked`)!.length === 0).length} of ${rows.length}`;
console.log(`${episodes.length} episodes, ${replayed.length} calls kept${values.parity ? `, same results as the shipped search: ${parity} of ${checked}` : ''}`);
console.log(`calls left out: ${Object.entries(dropped).map(([why, n]) => `${n} ${why}`).join(', ')}`);
const hasDigit = ranked.filter((r) => /\d/.test(r.call.query));
const otherScript = ranked.filter((r) => /[^\x00-\x7F]/.test(r.call.query) && /\p{L}/u.test(r.call.query.replace(/[\x00-\x7F]/g, '')));
for (const [title, rows] of [['ranked', ranked], ['with a digit', hasDigit], ['in another script', otherScript]] as const) {
  console.log(`no result, ${title}: shipped ${empty(rows, 'shipped')}, text fixes ${empty(rows, 'text fixes')}`);
}
console.log(`ranked calls that name a known file, branch, ticket or PR: ${ranked.filter((r) => r.facet).length} of ${ranked.length}`);
const labelled = replayed.filter((r) => r.relevant.size > 0);
report('ranked', labelled.filter((r) => !r.call.literal));
report('ranked, of episodes with a reformulation', labelled.filter((r) => !r.call.literal && isReformulated(r.episode)));
report('ranked, naming a known file, branch, ticket or PR', labelled.filter((r) => r.facet));
const missed = labelled.filter((r) => !r.call.literal && !found(r, 'fixes + sessions@5'));
console.log(`\nranked calls that fixes + sessions misses: ${missed.length}, of which a link from the first ${RELATED_SEEDS} results leads to a relevant session: ${missed.filter((r) => r.linked).length}`);
report('literal', labelled.filter((r) => r.call.literal));

const pool = [];
for (const episode of episodes) {
  const rows = replayed.filter((r) => r.episode === episode);
  const ids = new Set(rows.flatMap((r) => [...r.shown.values()].flat()));
  ids.delete(episode.sessionId);
  for (const o of episode.opened) if (known.has(o.sessionId)) ids.add(o.sessionId);
  pool.push({ id: episode.id, purpose: episode.purpose, at: episode.calls[0]!.ts, queries: episode.calls.map((c) => c.query), candidates: [...ids].sort() });
}
writeFileSync(join(out, 'pool.json'), JSON.stringify(pool, null, 1), { mode: 0o600 });
writeFileSync(join(out, 'results.json'), JSON.stringify(replayed.map((r) => ({ ...r, relevant: [...r.relevant], shown: Object.fromEntries(r.shown) })), null, 1), { mode: 0o600 });
console.log(`\nwrote ${join(out, 'pool.json')} and results.json`);
await closeConnection();
