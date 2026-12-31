import type { DuckDBConnection } from '@duckdb/node-api';
import { STAGE_DB, getLoaderConnection, queryRows } from '../../db/duckdb.js';
import { indexedWordsSql, textHashSql } from '../../db/search-index.js';
import { wordsSql } from '../../db/search-words.js';

// Requests wait while a slice is written, and its terms are held in memory.
const SLICE_CHARS = 2_000_000;

const CHANGED = `${STAGE_DB}.search_changed`;
const GONE = `${STAGE_DB}.search_gone`;
const SLICE = `${STAGE_DB}.search_slice`;
const SLICE_TERMS = `${STAGE_DB}.search_slice_terms`;

// Compares the index with `events`, so an update that stopped halfway is completed by the next one.
// The loader connection does the reading, and requests wait only for the writes.
export async function updateSearchIndex(conn: DuckDBConnection): Promise<void> {
  const loader = await getLoaderConnection();
  await loader.run(`
    CREATE OR REPLACE TABLE ${CHANGED} AS
    SELECT e.doc_id, ${textHashSql('e.text_content')} AS text_hash,
      sum(length(e.text_content)) OVER (ORDER BY e.ts DESC NULLS LAST, e.doc_id) // ${SLICE_CHARS} AS slice
    FROM events e
    ANTI JOIN search_docs d ON d.doc_id = e.doc_id AND d.text_hash = ${textHashSql('e.text_content')}
    WHERE length(e.text_content) > 0
  `);
  await loader.run(`
    CREATE OR REPLACE TABLE ${GONE} AS
    SELECT d.doc_id FROM search_docs d
    ANTI JOIN (SELECT doc_id FROM events WHERE length(text_content) > 0) e ON e.doc_id = d.doc_id
  `);

  const [gone] = await queryRows(loader, `SELECT count(*) AS n FROM ${GONE}`);
  if (Number(gone?.n ?? 0) > 0) {
    // Clearing the hash first lets a later update index the text again if it comes back after a crash here.
    await conn.run(`UPDATE search_docs SET text_hash = NULL WHERE doc_id IN (SELECT doc_id FROM ${GONE})`);
    await conn.run(`DELETE FROM search_terms WHERE doc_id IN (SELECT doc_id FROM ${GONE})`);
    await conn.run(`DELETE FROM search_docs WHERE doc_id IN (SELECT doc_id FROM ${GONE})`);
  }
  const slices = await queryRows(loader, `SELECT DISTINCT slice FROM ${CHANGED} ORDER BY slice`);
  for (const { slice } of slices) await writeSlice(conn, loader, Number(slice));

  for (const table of [CHANGED, GONE, SLICE, SLICE_TERMS]) await loader.run(`DROP TABLE IF EXISTS ${table}`);
}

async function writeSlice(conn: DuckDBConnection, loader: DuckDBConnection, slice: number): Promise<void> {
  const words = `
    SELECT doc_id, unnest(${wordsSql('text_content')}) AS word FROM events
    WHERE doc_id IN (SELECT doc_id FROM ${CHANGED} WHERE slice = ${slice})`;
  await loader.run(`
    CREATE OR REPLACE TABLE ${SLICE_TERMS} AS
    SELECT term, doc_id, count(*) AS tf
    FROM (${indexedWordsSql(words)})
    GROUP BY ALL
  `);
  await loader.run(`
    CREATE OR REPLACE TABLE ${SLICE} AS
    SELECT c.doc_id, c.text_hash, coalesce(t.len, 0) AS len
    FROM ${CHANGED} c
    LEFT JOIN (SELECT doc_id, sum(tf) AS len FROM ${SLICE_TERMS} GROUP BY doc_id) t ON t.doc_id = c.doc_id
    WHERE c.slice = ${slice}
  `);

  // The hash is cleared first and written last, so that the next update repeats a slice that stopped halfway.
  // Terms never exist without their search_docs row, or no update would find them again.
  await conn.run(`
    UPDATE search_docs SET text_hash = NULL, len = s.len FROM ${SLICE} s WHERE search_docs.doc_id = s.doc_id
  `);
  await conn.run(`
    INSERT INTO search_docs (doc_id, text_hash, len)
    SELECT doc_id, NULL, len FROM ${SLICE} WHERE doc_id NOT IN (SELECT doc_id FROM search_docs)
  `);
  await conn.run(`DELETE FROM search_terms WHERE doc_id IN (SELECT doc_id FROM ${SLICE})`);
  await conn.run(`INSERT INTO search_terms (term, doc_id, tf) SELECT term, doc_id, tf FROM ${SLICE_TERMS}`);
  await conn.run(`
    UPDATE search_docs SET text_hash = s.text_hash FROM ${SLICE} s WHERE search_docs.doc_id = s.doc_id
  `);
}
