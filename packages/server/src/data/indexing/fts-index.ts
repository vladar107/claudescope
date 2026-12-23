import type { DuckDBConnection } from '@duckdb/node-api';

export async function rebuildFtsIndex(conn: DuckDBConnection): Promise<void> {
  // Forks reuse UUIDs, but match_bm25 requires a unique key.
  await conn.run(`
    PRAGMA create_fts_index(
      'events', 'doc_id', 'text_content', ignore='[^a-z0-9]+', overwrite=1
    )
  `);
  await conn.run(`DELETE FROM meta WHERE key = 'fts_stale'`);
  // DuckDB can fail to replay FTS schema changes from the WAL after a crash.
  await conn.run('CHECKPOINT');
}
