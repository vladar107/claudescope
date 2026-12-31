import type { DuckDBConnection } from '@duckdb/node-api';
import { plainWordSql, termSql, wordsSql } from './search-words.js';

// Kept out of SCHEMA_DDL: a change there makes the indexer read every transcript again.
const SEARCH_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS search_docs (
     doc_id    UBIGINT NOT NULL,
     -- Hash of the indexed text. NULL while the document's terms are being written.
     text_hash UBIGINT,
     len       BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS search_terms (
     term   VARCHAR NOT NULL,
     doc_id UBIGINT NOT NULL,
     tf     BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS search_stop_words (word VARCHAR NOT NULL)`,
];

// Only for a connection that nothing else uses yet. `scratchDb` is an attached in-memory database.
export async function prepareSearchIndex(conn: DuckDBConnection, scratchDb: string): Promise<void> {
  for (const ddl of SEARCH_DDL) await conn.run(ddl);

  const stopWords = await conn.run('SELECT word FROM search_stop_words LIMIT 1');
  if ((await stopWords.getRowObjects()).length === 0) {
    // The fts extension exposes its stop words only through an index.
    await conn.run(`CREATE TABLE ${scratchDb}.stop_source (id INTEGER, body VARCHAR)`);
    await conn.run(`PRAGMA create_fts_index('${scratchDb}.main.stop_source', 'id', 'body')`);
    await conn.run(`INSERT INTO search_stop_words SELECT sw FROM ${scratchDb}.fts_main_stop_source.stopwords`);
    await conn.run(`DROP SCHEMA ${scratchDb}.fts_main_stop_source CASCADE`);
    await conn.run(`DROP TABLE ${scratchDb}.stop_source`);
  }
}

// Raise it when the words or terms of a text change, and the next update writes every document again.
const WORDS_REVISION = 2;

export function textHashSql(text: string): string {
  return `hash(${text}, ${WORDS_REVISION})`;
}

/** Adds the `term` to the rows of `words`, a query with the column `word`, and leaves out what the index never holds. */
export function indexedWordsSql(words: string): string {
  return `
    SELECT * EXCLUDE (plain), ${termSql('plain')} AS term
    FROM (SELECT *, ${plainWordSql('word')} AS plain FROM (${words}))
    WHERE plain <> '' AND plain NOT IN (SELECT word FROM search_stop_words)`;
}

// Leaves out the words that the index never holds, or no message would have every term of the query.
function queryTermsSql(query: string): string {
  return `SELECT DISTINCT term FROM (${indexedWordsSql(`SELECT unnest(${wordsSql(query, query)}) AS word`)})`;
}

// The words of `text` in the rows of `from` that the index holds under a term of the query, as 'word term,word term'.
// Making a word plain is slow, so each one is taken once.
export function matchedWordsSql(query: string, text: string, from: string): string {
  const words = `SELECT DISTINCT unnest(${wordsSql(text, query)}) AS word FROM ${from}`;
  return `
    SELECT string_agg(word || ' ' || term, ',') FROM (${indexedWordsSql(words)})
    WHERE term IN (${queryTermsSql(query)})`;
}

// BM25 with the constants and the statistics of the fts extension's match_bm25, so scores are the same.
export function searchScoresSql(query: string): string {
  return `
    WITH query_terms AS (${queryTermsSql(query)}),
    hits AS (SELECT term, doc_id, tf FROM search_terms WHERE term IN (SELECT term FROM query_terms)),
    frequencies AS (SELECT term, count(*) AS df FROM hits GROUP BY term),
    totals AS (
      SELECT count(*) AS n, (SELECT sum(len) FROM search_docs) / count(*) AS avg_len FROM events
    )
    SELECT h.doc_id AS doc_id,
      sum(log((n - df + 0.5) / (df + 0.5) + 1) * (tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * len / avg_len)))) AS score,
      count(*) = (SELECT count(*) FROM query_terms) AS every_term
    FROM hits h
    JOIN frequencies USING (term)
    JOIN search_docs d ON d.doc_id = h.doc_id
    CROSS JOIN totals
    GROUP BY h.doc_id`;
}
