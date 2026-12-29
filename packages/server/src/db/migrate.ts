import { DuckDBInstance } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { SCHEMA_DDL } from './schema.js';

type Definitions = Map<string, { table: string; sql: string }>;

async function definitions(conn: DuckDBConnection, kind: 'table' | 'index'): Promise<Definitions> {
  const reader = await conn.run(`
    SELECT ${kind}_name AS name, table_name, sql FROM duckdb_${kind === 'table' ? 'tables' : 'indexes'}()
    WHERE database_name = current_database() AND schema_name = 'main'
  `);
  const rows = await reader.getRowObjects();
  return new Map(rows.map((r) => [String(r.name), { table: String(r.table_name), sql: String(r.sql) }]));
}

async function columnNames(conn: DuckDBConnection, table: string): Promise<string[]> {
  const reader = await conn.run(`
    SELECT column_name FROM duckdb_columns()
    WHERE database_name = current_database() AND schema_name = 'main' AND table_name = '${table}'
    ORDER BY column_index
  `);
  return (await reader.getRowObjects()).map((r) => String(r.column_name));
}

async function targetDefinitions(): Promise<{ tables: Definitions; indexes: Definitions }> {
  const scratch = await DuckDBInstance.create(':memory:');
  const conn = await scratch.connect();
  try {
    for (const ddl of SCHEMA_DDL) await conn.run(ddl);
    return { tables: await definitions(conn, 'table'), indexes: await definitions(conn, 'index') };
  } finally {
    conn.disconnectSync();
    scratch.closeSync();
  }
}

// Keeps the rows readable until the indexer has loaded each file again. Only for a connection that
// nothing else uses yet: it opens a transaction, so that a crash leaves the old index as it was.
export async function migrateIndex(conn: DuckDBConnection, signature: string): Promise<void> {
  const target = await targetDefinitions();
  const tables = await definitions(conn, 'table');
  const indexes = await definitions(conn, 'index');
  const changed = [...target.tables].flatMap(([name, { sql }]) =>
    tables.has(name) && tables.get(name)!.sql !== sql ? [name] : [],
  );

  await conn.run('BEGIN');
  try {
    for (const [name, { table, sql }] of indexes) {
      if (changed.includes(table) || target.indexes.get(name)?.sql !== sql) await conn.run(`DROP INDEX "${name}"`);
    }
    for (const name of changed) await conn.run(`ALTER TABLE ${name} RENAME TO ${name}__old`);
    for (const ddl of SCHEMA_DDL) await conn.run(ddl);
    for (const name of changed) {
      const kept = new Set(await columnNames(conn, name));
      const shared = (await columnNames(conn, `${name}__old`)).filter((c) => kept.has(c)).join(', ');
      if (shared) await conn.run(`INSERT INTO ${name} BY NAME SELECT ${shared} FROM ${name}__old`);
      await conn.run(`DROP TABLE ${name}__old`);
    }
    await conn.run('UPDATE files SET indexed_at = NULL');
    await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_signature', '${signature}')`);
    await conn.run('COMMIT');
  } catch (err) {
    try {
      await conn.run('ROLLBACK');
    } catch {}
    throw err;
  }
}
