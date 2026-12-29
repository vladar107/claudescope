import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import {
  DEFAULT_DUCKDB_EXTENSION_DIR,
  DUCKDB_EXTENSION_DIR,
  DUCKDB_PATH,
  ensureStateDir,
} from '../config.js';
import { isPreEpochMtime } from '../util/mtime.js';
import { compactIndex, hasLostSpace } from './compact.js';
import { migrateIndex } from './migrate.js';
import { READ_POSITIONS_DDL, SCHEMA_DDL, SCHEMA_VERSION } from './schema.js';
import { prepareSearchIndex } from './search-index.js';

// Even whitespace in the DDL changes this signature and makes the indexer read every transcript again.
const SCHEMA_SIGNATURE = createHash('sha1')
  .update(`v${SCHEMA_VERSION}\n${SCHEMA_DDL.join('\n')}`)
  .digest('hex');

// Transcripts and the text to search are read into this in-memory database on their own connection, so
// large ones do not hold up the requests on the shared connection. Index tables are written on the shared one only.
export const STAGE_DB = 'stage';

let connection: DuckDBConnection | null = null;
let loader: DuckDBConnection | null = null;
let instance: DuckDBInstance | null = null;
let connecting: Promise<DuckDBConnection> | null = null;

async function tableExists(conn: DuckDBConnection, name: string): Promise<boolean> {
  const reader = await conn.run(
    `SELECT count(*) AS n FROM information_schema.tables WHERE table_name = '${name}'`,
  );
  const rows = await reader.getRowObjects();
  return Number(rows[0]?.n ?? 0) > 0;
}

type IndexState = 'new' | 'current' | 'outdated' | 'unusable';

async function indexState(conn: DuckDBConnection): Promise<IndexState> {
  if (!(await tableExists(conn, 'files'))) return 'new';
  if (!(await tableExists(conn, 'meta'))) return 'unusable';
  try {
    const reader = await conn.run("SELECT value FROM meta WHERE key = 'schema_signature'");
    const rows = await reader.getRowObjects();
    return String(rows[0]?.value ?? '') === SCHEMA_SIGNATURE ? 'current' : 'outdated';
  } catch {
    return 'unusable';
  }
}

interface OpenIndex {
  conn: DuckDBConnection;
  loader: DuckDBConnection;
  inst: DuckDBInstance;
}

async function openInstance(): Promise<DuckDBInstance> {
  const inst = await DuckDBInstance.create(DUCKDB_PATH);
  try {
    if (!(await hasLostSpace(inst))) return inst;
  } catch (err) {
    inst.closeSync();
    throw err;
  }
  await compactIndex(inst, DUCKDB_PATH);
  return DuckDBInstance.create(DUCKDB_PATH);
}

async function openAndPrepare(): Promise<OpenIndex> {
  ensureStateDir(dirname(DUCKDB_PATH));
  // An override may point to a shared cache whose permissions we must preserve.
  if (DUCKDB_EXTENSION_DIR === DEFAULT_DUCKDB_EXTENSION_DIR) ensureStateDir(DUCKDB_EXTENSION_DIR);
  else mkdirSync(DUCKDB_EXTENSION_DIR, { recursive: true });
  const inst = await openInstance();
  let conn: DuckDBConnection | undefined;
  try {
    conn = await inst.connect();
    return await prepare(inst, conn);
  } catch (err) {
    try {
      // An open connection keeps the file in use, and on Windows the next attempt to open it fails.
      conn?.disconnectSync();
      inst.closeSync();
    } catch {}
    throw err;
  }
}

async function prepare(inst: DuckDBInstance, conn: DuckDBConnection): Promise<OpenIndex> {
  await conn.run(`SET extension_directory = ${sqlString(DUCKDB_EXTENSION_DIR)}`);
  await conn.run('INSTALL json; LOAD json;');
  await conn.run('INSTALL fts; LOAD fts;');

  const state = await indexState(conn);
  if (state === 'unusable') {
    throw new Error(`index has no readable schema version (expected v${SCHEMA_VERSION}); rebuilding`);
  }
  if (state === 'outdated') {
    console.warn(`[duckdb] index is from another version; keeping it while its transcripts are read again (v${SCHEMA_VERSION})`);
    await migrateIndex(conn, SCHEMA_SIGNATURE);
  } else {
    for (const ddl of SCHEMA_DDL) {
      await conn.run(ddl);
    }
    await conn.run(
      `INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_signature', '${SCHEMA_SIGNATURE}')`,
    );
  }
  await conn.run(READ_POSITIONS_DDL);
  await conn.run(`ATTACH ':memory:' AS ${STAGE_DB}`);
  await prepareSearchIndex(conn, STAGE_DB);
  return { conn, loader: await inst.connect(), inst };
}

const LOCK_CONFLICT = /Could not set lock on file/i;

// DuckDB reports a full disk in the system's own words, Node with the code.
const OS_FAILURE = /\b(EACCES|EPERM|ENOSPC)\b|No space left on device|not enough space on the disk/i;

function isExtensionFailure(message: string): boolean {
  if (/Failed to download extension/i.test(message)) return true;
  if (/IO Error: Extension/i.test(message)) return true;
  if (/Could not establish connection/i.test(message)) return true;
  if (!/extension/i.test(message)) return false;
  return /could not be loaded|not found|\bHTTP\b/i.test(message);
}

// Lock and extension failures say nothing about database corruption.
export function isNonCorruptionOpenError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && OS_FAILURE.test(code)) return true;

  const message = err instanceof Error ? err.message : String(err ?? '');
  if (LOCK_CONFLICT.test(message) || OS_FAILURE.test(message)) return true;
  return isExtensionFailure(message);
}

function describeOpenFailure(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err ?? '');
  let hint: string;
  if (LOCK_CONFLICT.test(message)) {
    const holder = message.match(/Conflicting lock is held in (.+?) by user/)?.[1];
    hint =
      `another Claudescope (or other DuckDB) process already holds the index lock — ` +
      `${holder ?? 'holder unknown'}. Stop it (\`claudescope stop\`) or run this one ` +
      `against a different DUCKDB_PATH; the index was left untouched.`;
  } else if (isExtensionFailure(message)) {
    hint =
      `the DuckDB \`json\`/\`fts\` extensions could not be installed. They are ` +
      `downloaded once from DuckDB's extension repository into ${DUCKDB_EXTENSION_DIR} ` +
      `(override: DUCKDB_EXTENSION_DIR), so this needs network access — or a copy of ` +
      `that directory. The index was left untouched.`;
  } else {
    hint =
      `the index file is not usable (check permissions and free disk space). ` +
      `It was left untouched.`;
  }
  return new Error(`[duckdb] cannot open index at ${DUCKDB_PATH}: ${hint} Cause: ${message}`, {
    cause: err,
  });
}

export function discardDbFiles(): void {
  for (const suffix of ['', '.wal', '.tmp', '.compact', '.compact.wal']) {
    rmSync(`${DUCKDB_PATH}${suffix}`, { force: true, recursive: true });
  }
}

export async function getConnection(): Promise<DuckDBConnection> {
  if (connection) return connection;
  if (connecting) return connecting;

  connecting = (async () => {
    let opened: OpenIndex;
    try {
      opened = await openAndPrepare();
    } catch (err) {
      if (isNonCorruptionOpenError(err)) throw describeOpenFailure(err);
      console.warn(
        `[duckdb] failed to open index at ${DUCKDB_PATH}; discarding and rebuilding. Cause:`,
        err instanceof Error ? err.message : err,
      );
      discardDbFiles();
      opened = await openAndPrepare();
    }
    connection = opened.conn;
    loader = opened.loader;
    instance = opened.inst;
    return opened.conn;
  })();

  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

export async function getLoaderConnection(): Promise<DuckDBConnection> {
  await getConnection();
  return loader!;
}

export async function closeConnection(): Promise<void> {
  try {
    loader?.disconnectSync();
  } catch {}
  try {
    connection?.disconnectSync();
  } catch {}
  try {
    instance?.closeSync();
  } catch {}
  connection = null;
  loader = null;
  instance = null;
}

export async function queryRows(
  conn: DuckDBConnection,
  sql: string,
): Promise<Record<string, unknown>[]> {
  const reader = await conn.run(sql);
  const rows = await reader.getRowObjects();
  return rows.map(normalizeRow);
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function sqlLikeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// DuckDB treats file arguments as globs, even for a single file.
export function sqlPath(path: string): string {
  assertDuckDbCanStat(path);
  return sqlString(path.replace(/[*?[]/g, (c) => `[${c}]`));
}

function assertDuckDbCanStat(path: string): void {
  if (process.platform !== 'win32') return;
  const mtimeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (mtimeMs !== undefined && isPreEpochMtime(mtimeMs)) {
    throw new Error(`DuckDB on Windows cannot read a file modified before 1970: ${path}`);
  }
}
