import { existsSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';

const COPY = 'compact_copy';

async function column(conn: DuckDBConnection, sql: string): Promise<string[]> {
  const rows = await (await conn.run(sql)).getRowObjects();
  return rows.map((r) => String(Object.values(r)[0]));
}

// Up to 0.34 the search index was the fts extension's own, in this schema. Each of its rebuilds left
// 9 MB in the file that DuckDB never uses again and that only a copy of the tables gives back.
export async function hasLostSpace(inst: DuckDBInstance): Promise<boolean> {
  const conn = await inst.connect();
  try {
    const found = await column(
      conn,
      `SELECT schema_name FROM duckdb_schemas()
       WHERE database_name = current_database() AND schema_name = 'fts_main_events'`,
    );
    return found.length > 0;
  } finally {
    conn.disconnectSync();
  }
}

async function copyTables(conn: DuckDBConnection, copyPath: string): Promise<void> {
  const [source] = await column(conn, 'SELECT current_database()');
  const inMain = `database_name = current_database() AND schema_name = 'main'`;
  const tables = await column(conn, `SELECT table_name FROM duckdb_tables() WHERE ${inMain}`);
  // The definitions keep their text, because the migration compares it with the current one.
  const tableDdl = await column(conn, `SELECT sql FROM duckdb_tables() WHERE ${inMain}`);
  const indexDdl = await column(conn, `SELECT sql FROM duckdb_indexes() WHERE ${inMain}`);

  await conn.run('CHECKPOINT');
  await conn.run(`ATTACH '${copyPath.replace(/'/g, "''")}' AS ${COPY}`);
  await conn.run(`USE ${COPY}`);
  for (const ddl of tableDdl) await conn.run(ddl);
  for (const table of tables) {
    await conn.run(`INSERT INTO ${COPY}.main."${table}" SELECT * FROM "${source}".main."${table}"`);
  }
  for (const ddl of indexDdl) await conn.run(ddl);
  await conn.run(`USE "${source}"`);
  await conn.run(`DETACH ${COPY}`);
}

const megabytes = (path: string): number => Math.round(statSync(path).size / 1e6);

/**
 * Replaces the index file with a copy of its tables and closes the instance, also when the copy fails: a full
 * disk can leave it unusable. Until the copy is complete the old file stays as it is, so the next start tries again.
 */
export async function compactIndex(inst: DuckDBInstance, dbPath: string): Promise<void> {
  const target = realpathSync(dbPath);
  const copyPath = `${target}.compact`;
  const removeCopy = (): void => {
    for (const path of [copyPath, `${copyPath}.wal`]) rmSync(path, { force: true });
  };
  const started = Date.now();
  console.warn('[duckdb] giving back disk space that an earlier version lost in the index; this happens once');
  try {
    try {
      removeCopy();
      const conn = await inst.connect();
      try {
        await copyTables(conn, copyPath);
      } finally {
        conn.disconnectSync();
      }
      // The open instance holds the lock. Closed before the rename, it would let another process open the old file
      // and later put its own copy over the new one. Windows cannot replace an open file.
      if (process.platform === 'win32') inst.closeSync();
      // DuckDB would replay a log that is left behind on the wrong file.
      if ([dbPath, copyPath].some((path) => existsSync(`${path}.wal`))) throw new Error('a write-ahead log is left');
      const before = megabytes(target);
      renameSync(copyPath, target);
      console.warn(`[duckdb] index compacted from ${before} MB to ${megabytes(target)} MB in ${Date.now() - started} ms`);
    } finally {
      inst.closeSync();
    }
  } catch (err) {
    console.warn(
      '[duckdb] could not compact the index; it stays as it is until the next start. Cause:',
      err instanceof Error ? err.message : err,
    );
    try {
      removeCopy();
    } catch {}
  }
}
