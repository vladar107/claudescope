import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { SCAN_VERSION, type SecretFinding } from './scan.js';

const INSERT_CHUNK = 500;

/** For a query with the files table as `f`. */
const IS_SCANNED = `EXISTS (
  SELECT 1 FROM secret_scans s
  WHERE s.file_path = f.path AND s.mtime_ms = f.mtime_ms AND s.size_bytes = f.size_bytes
    AND s.revision = ${sqlString(SCAN_VERSION)})`;

export const SCANNED_FILES_SQL = `SELECT f.path FROM files f WHERE ${IS_SCANNED}`;

interface ScanState {
  unscanned: Set<string>;
  /** Scanned, and not yet written to the table. */
  scanned: Set<string>;
  /** While both tables are empty, as in a first build, no statement has to clear them for each file. */
  empty: boolean;
}

// Read once per open index, so that an idle pass costs no query.
const states = new WeakMap<DuckDBConnection, ScanState>();

async function stateOf(conn: DuckDBConnection): Promise<ScanState> {
  const known = states.get(conn);
  if (known) return known;
  // An older version of the app removes a file without its findings.
  for (const table of ['secret_findings', 'secret_scans']) {
    await conn.run(`DELETE FROM ${table} WHERE file_path NOT IN (SELECT path FROM files)`);
  }
  // Nor does it know that a file whose session it gave to another machine's copy, or took from one, needs a scan.
  await conn.run(`
    DELETE FROM secret_scans WHERE event_count <> (SELECT count(*) FROM events e WHERE e.file_path = secret_scans.file_path)
  `);
  // A load that a crash stopped can leave events without a files row.
  const rows = await queryRows(
    conn,
    `SELECT path FROM (SELECT path FROM files UNION SELECT DISTINCT file_path FROM events)
     WHERE path NOT IN (${SCANNED_FILES_SQL})`,
  );
  const [stored] = await queryRows(
    conn,
    'SELECT EXISTS (FROM secret_findings) OR EXISTS (FROM secret_scans) AS filled',
  );
  const state = {
    unscanned: new Set(rows.map((r) => String(r.path))),
    scanned: new Set<string>(),
    empty: stored?.filled !== true,
  };
  states.set(conn, state);
  return state;
}

/** Files to scan. A new file counts from its first load. */
export async function unscannedFiles(conn: DuckDBConnection): Promise<ReadonlySet<string>> {
  return (await stateOf(conn)).unscanned;
}

const nullable = (value: string | null): string => (value === null ? 'NULL' : sqlString(value));

/** Findings that are stored already are not stored twice, as when a scan read lines that the load did not. */
async function insertFindings(conn: DuckDBConnection, path: string, findings: SecretFinding[]): Promise<void> {
  const file = sqlString(path);
  if (findings.length > 0) (await stateOf(conn)).empty = false;
  for (let i = 0; i < findings.length; i += INSERT_CHUNK) {
    const values = findings
      .slice(i, i + INSERT_CHUNK)
      .map((f) => `(${[f.sessionId, f.uuid, f.ts, f.forkedFrom, f.kind, f.place, f.masked].map(nullable).join(', ')})`);
    await conn.run(`
      INSERT INTO secret_findings
      SELECT ${file}, session_id, uuid, try_cast(ts AS TIMESTAMP), forked_from, kind, place, masked
      FROM (VALUES ${values.join(', ')}) AS v(session_id, uuid, ts, forked_from, kind, place, masked)
      WHERE session_id NOT IN (SELECT session_id FROM shadowed_sessions WHERE file_path = ${file})
      EXCEPT SELECT * FROM secret_findings WHERE file_path = ${file}
    `);
  }
}

// A file that is read again without a change keeps its time and size, so its old scan would still count.
async function forgetScan(conn: DuckDBConnection, path: string): Promise<void> {
  if ((await stateOf(conn)).empty) return;
  await conn.run(`DELETE FROM secret_scans WHERE file_path = ${sqlString(path)}`);
}

async function forgetFindings(conn: DuckDBConnection, path: string): Promise<void> {
  if ((await stateOf(conn)).empty) return;
  await conn.run(`DELETE FROM secret_findings WHERE file_path = ${sqlString(path)}`);
}

/**
 * Replaces the findings of a file. With null it was not scanned, and stays so without findings. A scan that is not
 * `complete` leaves it unscanned too.
 */
export async function replaceFindings(
  conn: DuckDBConnection,
  path: string,
  findings: SecretFinding[] | null,
  complete = true,
): Promise<void> {
  const { unscanned, scanned } = await stateOf(conn);
  unscanned.add(path);
  scanned.delete(path);
  await forgetScan(conn, path);
  await forgetFindings(conn, path);
  if (!findings) return;
  await insertFindings(conn, path, findings);
  if (complete) scanned.add(path);
}

/** Adds the findings of added lines. They complete the scan only of a file whose earlier lines are scanned. */
export async function addFindings(
  conn: DuckDBConnection,
  path: string,
  findings: SecretFinding[] | null,
): Promise<void> {
  const { unscanned, scanned } = await stateOf(conn);
  const complete = findings !== null && (scanned.has(path) || !unscanned.has(path));
  unscanned.add(path);
  scanned.delete(path);
  await forgetScan(conn, path);
  if (!findings) return;
  await insertFindings(conn, path, findings);
  if (complete) scanned.add(path);
}

/** Call it after the files rows are written, so that each scan belongs to its row. */
export async function saveScans(conn: DuckDBConnection): Promise<void> {
  const state = await stateOf(conn);
  const { unscanned, scanned } = state;
  if (scanned.size === 0) return;
  state.empty = false;
  const paths = [...scanned];
  await conn.run(`
    INSERT OR REPLACE INTO secret_scans (file_path, mtime_ms, size_bytes, event_count, revision)
    SELECT path, mtime_ms, size_bytes, (SELECT count(*) FROM events e WHERE e.file_path = files.path),
           ${sqlString(SCAN_VERSION)}
    FROM files WHERE path IN (${paths.map(sqlString).join(', ')})
  `);
  scanned.clear();
  for (const path of paths) unscanned.delete(path);
}

/** Call it before the rows of a file are written: a load that stops halfway must not look scanned. */
export async function awaitScan(conn: DuckDBConnection, path: string): Promise<void> {
  (await stateOf(conn)).unscanned.add(path);
}

export async function forgetSecrets(conn: DuckDBConnection, path: string): Promise<void> {
  const { unscanned, scanned } = await stateOf(conn);
  await forgetFindings(conn, path);
  await forgetScan(conn, path);
  unscanned.delete(path);
  scanned.delete(path);
}
