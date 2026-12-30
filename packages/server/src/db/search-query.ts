import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from './duckdb.js';
import { plainWordsSql } from './search-index.js';
import { termSql, WORD_PATTERN } from './search-words.js';

// Every index has the same ones. Joining them in each search takes longer than finding the terms.
let stopWords: ReadonlySet<string> | undefined;

/** The term of each word that the index can hold, as `indexedWordsSql` finds it. */
export async function termsOfWords(conn: DuckDBConnection, words: Iterable<string>): Promise<Map<string, string>> {
  const list = [...new Set(words)].map(sqlString).join(', ');
  if (!list) return new Map();
  stopWords ??= new Set((await queryRows(conn, 'SELECT word FROM search_stop_words')).map((r) => String(r.word)));
  const rows = await queryRows(conn, `SELECT word, plain, ${termSql('plain')} AS term FROM (${plainWordsSql(`SELECT unnest([${list}]) AS word`)})`);
  return new Map(rows.filter((r) => r.plain !== '' && !stopWords!.has(String(r.plain))).map((r) => [String(r.word), String(r.term)]));
}

/** The different terms of a query. A word that the index never holds has none, or no message would have them all. */
export async function queryTerms(conn: DuckDBConnection, query: string): Promise<{ terms: string[]; termOfWord: Map<string, string> }> {
  const termOfWord = await termsOfWords(conn, query.match(WORD_PATTERN) ?? []);
  return { terms: [...new Set(termOfWord.values())], termOfWord };
}

// BM25 with the constants and the statistics of the fts extension's match_bm25, so scores are the same.
// `terms` has one bit for each of the query's terms, set for those in the document, as lists of words are slower to
// combine.
export function searchScoresSql(terms: string[]): string {
  const bits = terms.map((term, i) => `WHEN ${sqlString(term)} THEN '${'0'.repeat(i)}1${'0'.repeat(terms.length - i - 1)}'::BIT`);
  return `
    WITH hits AS (SELECT term, doc_id, tf FROM search_terms WHERE term IN (${terms.map(sqlString).join(', ') || 'NULL'})),
    frequencies AS (SELECT term, count(*) AS df FROM hits GROUP BY term),
    totals AS (
      SELECT count(*) AS n, (SELECT sum(len) FROM search_docs) / count(*) AS avg_len FROM events
    )
    SELECT h.doc_id AS doc_id,
      sum(log((n - df + 0.5) / (df + 0.5) + 1) * (tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * len / avg_len)))) AS score,
      bit_or(${bits.length ? `CASE h.term ${bits.join(' ')} END` : 'NULL::BIT'}) AS terms
    FROM hits h
    JOIN frequencies USING (term)
    JOIN search_docs d ON d.doc_id = h.doc_id
    CROSS JOIN totals
    GROUP BY h.doc_id`;
}
