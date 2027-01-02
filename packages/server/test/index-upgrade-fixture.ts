import { expect, vi } from 'vitest';
import { DuckDBConnection } from '@duckdb/node-api';
import type { AgentConnector } from '../src/connectors/types.js';
import { closeDatabaseCopies } from './close-database-copies.js';

export type Row = Record<string, unknown>;

/** Starts the app's modules again, as a new process would. A slice of 0 ms reads one outdated file per pass. */
export async function bootApp(sliceMs: number, patch: (connectors: readonly AgentConnector[]) => void = () => {}) {
  process.env.RELOAD_SLICE_MS = String(sliceMs);
  closeDatabaseCopies();
  vi.resetModules();
  patch((await import('../src/connectors/registry.js')).connectors);
  const index = await import('../src/data/indexing/index.js');
  const lifecycle = await import('../src/indexer-lifecycle.js');
  const db = await import('../src/db/duckdb.js');
  const rows = async (sql: string): Promise<Row[]> => db.queryRows(await db.getConnection(), sql);
  const run = async (sql: string): Promise<void> => void (await (await db.getConnection()).run(sql));
  const outdated = async (): Promise<string[]> =>
    (await rows('SELECT path FROM files WHERE indexed_at IS NULL ORDER BY path')).map((r) => String(r.path));
  /** Every table, once each file is scanned for secrets. */
  const contents = async (): Promise<Record<string, Row[]>> => {
    await scanAll(index);
    const out: Record<string, Row[]> = {};
    const tables = await rows(
      `SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' AND database_name = current_database() ORDER BY table_name`,
    );
    for (const { table_name: name } of tables) {
      const columns = name === 'files' ? '* EXCLUDE (indexed_at)' : '*';
      out[String(name)] = await rows(`SELECT ${columns} FROM "${String(name)}" ORDER BY ALL`);
    }
    return out;
  };
  return { ...index, lifecycle, close: db.closeConnection, discard: db.discardDbFiles, rows, run, outdated, contents };
}
export type App = Awaited<ReturnType<typeof bootApp>>;

/** Runs passes until every file is scanned for secrets, which the first pass leaves to the next ones. */
export async function scanAll(index: { hasUnscannedFiles(): boolean; reindex(): Promise<unknown> }): Promise<void> {
  for (let n = 0; index.hasUnscannedFiles(); n++) {
    if (n > 200) throw new Error('the scan for secrets never ends');
    await index.reindex();
  }
}

/** Runs passes until no file is outdated and returns how many it took. */
export async function reload(app: App, afterEach: () => Promise<void> = async () => {}): Promise<number> {
  let n = 0;
  for (; app.hasOutdatedFiles(); n++) {
    if (n > 200) throw new Error('the reload never ends');
    await app.reindex();
    await afterEach();
  }
  return n;
}

/** Runs one pass in which the first write that matches fails. */
export async function passWithFailedWrite(write: RegExp, pass: () => Promise<void>): Promise<void> {
  const run = DuckDBConnection.prototype.run;
  let failures = 0;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
    if (failures === 0 && write.test(sql)) {
      failures += 1;
      return Promise.reject(new Error('injected write failure'));
    }
    return run.call(this, sql, ...rest);
  });
  try {
    await pass();
  } finally {
    spy.mockRestore();
  }
  expect(failures).toBe(1);
}

export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Waits for the pass in flight, and for the lifecycle to start the next one or not. */
export async function passEnds(app: App): Promise<void> {
  if (!app.isReindexInFlight()) throw new Error('no pass is running');
  await app.reindex().catch(() => {});
  await tick();
}

export async function idle(app: App): Promise<void> {
  await tick();
  for (let n = 0; app.isReindexInFlight(); n++) {
    if (n > 200) throw new Error('the indexer never comes to rest');
    await passEnds(app);
  }
}

export const OLD_SEARCH_SCHEMA = `SELECT schema_name FROM duckdb_schemas() WHERE schema_name = 'fts_main_events'`;

/**
 * Gives the index the search index that versions up to 0.34 kept. DuckDB 2 loses no space in its rebuilds as 1.5 did,
 * so the file is larger than its copy only by this search index and by free blocks.
 */
export async function writeOldSearchIndex(app: App): Promise<void> {
  for (const table of ['search_docs', 'search_terms', 'search_stop_words']) await app.run(`DROP TABLE ${table}`);
  for (let n = 0; n < 10; n++) {
    await app.run(`PRAGMA create_fts_index('events', 'doc_id', 'text_content', ignore='[^a-z0-9]+', overwrite=1)`);
    await app.run('CHECKPOINT');
  }
  await app.run(`INSERT INTO meta (key, value) VALUES ('fts_stale', '1')`);
  await app.run('CHECKPOINT');
  if ((await app.rows(OLD_SEARCH_SCHEMA)).length !== 1) throw new Error('the old search index is missing');
}
