import type { DuckDBConnection } from '@duckdb/node-api';
import { plainWordSql, termSql } from './search-words.js';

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

export const plainWordsSql = (words: string): string => `SELECT *, ${plainWordSql('word')} AS plain FROM (${words})`;

/** Adds the `term` to the rows of `words`, a query with the column `word`, and leaves out what the index never holds. */
export function indexedWordsSql(words: string): string {
  return `
    SELECT * EXCLUDE (plain), ${termSql('plain')} AS term
    FROM (${plainWordsSql(words)})
    WHERE plain <> '' AND plain NOT IN (SELECT word FROM search_stop_words)`;
}
