import { homedir } from 'node:os';
import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from '../../src/db/duckdb.js';
import { projectIdFromCwd } from '../../src/data/projects/id.js';
import type { SearchCall } from './calls.js';

export interface Hit {
  sessionId: string;
  score: number;
  exact: boolean;
  terms: string[];
}

/** `ascii` is the shipped index. `unicode` keeps the words of every script and stems Cyrillic ones as Russian. */
export type Words = 'ascii' | 'unicode';

// Without the detour strip_accents turns "й" into "и", and the stemmer no longer knows the endings.
const PLAIN = (text: string): string => `replace(strip_accents(replace(lower(nfc_normalize(${text})), 'й', chr(57344))), chr(57344), 'й')`;
const UNICODE_WORDS = (text: string): string =>
  `string_split_regex(regexp_replace(${PLAIN(text)}, '[^\\p{L}\\p{N}]+', ' ', 'g'), '\\s+')`;
const UNICODE_STEM = (word: string): string =>
  `CASE WHEN regexp_matches(${word}, '\\p{Cyrillic}') THEN stem(${word}, 'russian') ELSE stem(${word}, 'porter') END`;

const TERMS: Record<Words, string> = { ascii: 'search_terms', unicode: 'temp.eval_terms' };

export const sqlList = (values: Iterable<string>): string => `(${[...values, ''].map(sqlString).join(', ')})`;

export async function buildUnicodeIndex(conn: DuckDBConnection): Promise<void> {
  await conn.run(`CREATE OR REPLACE TEMP TABLE eval_other AS
    SELECT doc_id, text_content FROM events WHERE regexp_matches(text_content, '[^\\x00-\\x7F]')`);
  await conn.run(`CREATE OR REPLACE TEMP TABLE eval_terms AS
    SELECT term, doc_id, tf FROM search_terms WHERE doc_id NOT IN (SELECT doc_id FROM eval_other)
    UNION ALL
    SELECT ${UNICODE_STEM('word')} AS term, doc_id, count(*) AS tf
    FROM (SELECT doc_id, unnest(${UNICODE_WORDS('text_content')}) AS word FROM eval_other)
    WHERE word <> '' AND word NOT IN (SELECT word FROM search_stop_words)
    GROUP BY 1, 2`);
  await conn.run(`CREATE OR REPLACE TEMP TABLE eval_docs AS
    SELECT words, doc_id, len, ts
    FROM (SELECT 'ascii' AS words, doc_id, len FROM search_docs
          UNION ALL SELECT 'unicode', doc_id, sum(tf)::BIGINT FROM eval_terms GROUP BY doc_id)
    JOIN events USING (doc_id)`);
}

export async function queryTerms(conn: DuckDBConnection, query: string, words: Words): Promise<string[]> {
  const q = sqlString(query);
  const split = words === 'unicode' ? UNICODE_WORDS(q) : `string_split_regex(regexp_replace(lower(strip_accents(${q})), '[^a-z0-9]+', ' ', 'g'), '\\s+')`;
  const rows = await queryRows(
    conn,
    `SELECT DISTINCT ${words === 'unicode' ? UNICODE_STEM('word') : "stem(word, 'porter')"} AS term
     FROM (SELECT unnest(${split}) AS word)
     WHERE word <> '' AND word NOT IN (SELECT word FROM search_stop_words) ORDER BY term`,
  );
  return rows.map((r) => String(r.term));
}

/** The sessions of a project id, or null for an unknown one. A synced project has a local path now, but a call
 *  names the project id of the machine it ran on. */
export async function projectSessions(conn: DuckDBConnection): Promise<(id: string) => string[] | null> {
  const byCwd = new Map<string, string[]>();
  for (const s of await queryRows(conn, 'SELECT id, project_cwd FROM sessions WHERE project_cwd IS NOT NULL')) {
    byCwd.set(String(s.project_cwd), [...(byCwd.get(String(s.project_cwd)) ?? []), String(s.id)]);
  }
  const meta = new Map((await queryRows(conn, 'SELECT key, value FROM meta')).map((r) => [String(r.key), String(r.value)]));
  const homes = [homedir(), ...Object.values(JSON.parse(meta.get('remote_homes') ?? '{}') as Record<string, string>)];
  const cwdOf = new Map<string, string>();
  for (const cwd of byCwd.keys()) {
    const home = homes.find((h) => cwd.startsWith(`${h}/`));
    if (home) for (const h of homes) cwdOf.set(projectIdFromCwd(h + cwd.slice(home.length)), cwd);
  }
  for (const link of JSON.parse(meta.get('project_links') ?? '[]') as { remoteCwd: string; localCwd: string | null }[]) {
    if (byCwd.has(link.localCwd ?? link.remoteCwd)) cwdOf.set(projectIdFromCwd(link.remoteCwd), link.localCwd ?? link.remoteCwd);
  }
  for (const cwd of byCwd.keys()) cwdOf.set(projectIdFromCwd(cwd), cwd);
  return (id) => byCwd.get(cwdOf.get(id) ?? '') ?? null;
}

/** Every message that matches in the order of `searchSessions` or `searchLiteral`, as of the time of the call. */
export async function messageHits(
  conn: DuckDBConnection,
  call: SearchCall,
  inProject: string[] | null,
  words: Words,
): Promise<Hit[]> {
  const past = `ts < ${sqlString(call.ts)}::TIMESTAMPTZ AT TIME ZONE 'UTC'`;
  const filters = [`e.${past}`];
  if (call.role === 'user' || call.role === 'assistant') filters.push(`e.role = ${sqlString(call.role)}`);
  if (inProject) filters.push(`e.session_id IN ${sqlList(inProject)}`);
  const where = filters.join(' AND ');
  const q = sqlString(call.query);
  const tieBreak = 'e.ts DESC NULLS LAST, e.session_id, e.uuid, e.file_path';

  if (call.literal) {
    const rows = await queryRows(
      conn,
      `SELECT e.session_id FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE ${where} AND (contains(lower(coalesce(e.text_content, '')), lower(${q}))
         OR contains(lower(coalesce(e.tool_error_text, '')), lower(${q}))
         OR contains(lower(e.tool_names), lower(${q})) OR contains(lower(e.skill_names), lower(${q})))
       ORDER BY ${tieBreak}`,
    );
    return rows.map((r) => ({ sessionId: String(r.session_id), score: 0, exact: true, terms: [] }));
  }

  const exact = /\d/.test(call.query) ? `contains(lower(e.text_content), lower(${q}))` : 'FALSE';
  const rows = await queryRows(
    conn,
    `WITH docs AS (SELECT doc_id, len FROM temp.eval_docs WHERE words = '${words}' AND ${past}),
     hits AS (SELECT term, doc_id, tf, len FROM ${TERMS[words]} JOIN docs USING (doc_id) WHERE term IN ${sqlList(await queryTerms(conn, call.query, words))}),
     frequencies AS (SELECT term, count(*) AS df FROM hits GROUP BY term),
     totals AS (SELECT count(*) AS n, (SELECT sum(len) FROM docs) / count(*) AS avg_len FROM events WHERE ${past}),
     scores AS (
       SELECT h.doc_id, string_agg(h.term, ' ') AS terms,
         sum(log((n - df + 0.5) / (df + 0.5) + 1) * (tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * len / avg_len)))) AS score
       FROM hits h JOIN frequencies USING (term) CROSS JOIN totals
       GROUP BY h.doc_id
     )
     SELECT e.session_id, score, terms, ${exact} AS exact
     FROM scores JOIN events e USING (doc_id) JOIN sessions s ON s.id = e.session_id
     WHERE ${where} AND e.text_content IS NOT NULL
     ORDER BY exact DESC, round(score, 9) DESC, ${tieBreak}`,
  );
  return rows.map((r) => ({
    sessionId: String(r.session_id),
    score: Number(r.score),
    exact: r.exact === true,
    terms: String(r.terms).split(' '),
  }));
}
