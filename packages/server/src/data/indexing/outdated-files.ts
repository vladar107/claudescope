import type { DuckDBConnection } from '@duckdb/node-api';
import { connectorById, connectors } from '../../connectors/registry.js';
import { isUnreadable } from '../../connectors/source-files.js';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { storedPath } from '../kept/links.js';

// Read once per open index, so that an idle pass costs no query.
const outdatedByConnection = new WeakMap<DuckDBConnection, Map<string, string>>();

const revisionKey = (connectorId: string): string => `index_revision:${connectorId}`;

async function markChangedConnectors(conn: DuckDBConnection): Promise<void> {
  const rows = await queryRows(conn, `SELECT key, value FROM meta WHERE starts_with(key, ${sqlString(revisionKey(''))})`);
  const recorded = new Map(rows.map((r) => [String(r.key), String(r.value)]));
  for (const { id, indexRevision } of connectors) {
    const key = revisionKey(id);
    if ((recorded.get(key) ?? '1') === String(indexRevision)) continue;
    await conn.run(`UPDATE files SET indexed_at = NULL WHERE connector_id = ${sqlString(id)}`);
    await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(key)}, '${indexRevision}')`);
  }
}

// The files whose rows another version of the app wrote, with the session each had there. They have
// files.indexed_at NULL and stay readable until they are loaded again.
export async function outdatedFilesOf(conn: DuckDBConnection): Promise<ReadonlyMap<string, string>> {
  const known = outdatedByConnection.get(conn);
  if (known) return known;
  await markChangedConnectors(conn);
  const rows = await queryRows(conn, 'SELECT path, session_id FROM files WHERE indexed_at IS NULL');
  const outdated = new Map(rows.map((r) => [String(r.path), String(r.session_id ?? '')]));
  outdatedByConnection.set(conn, outdated);
  return outdated;
}

export async function markFilesCurrent(conn: DuckDBConnection, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await conn.run(`UPDATE files SET indexed_at = now() WHERE path IN (${paths.map(sqlString).join(', ')})`);
  const outdated = outdatedByConnection.get(conn);
  for (const path of paths) outdated?.delete(path);
}

/** For files that were just loaded, which have files.indexed_at NULL already: has a later pass load them again. */
export function keepFilesOutdated(conn: DuckDBConnection, sessionByPath: Map<string, string>): void {
  const outdated = outdatedByConnection.get(conn);
  for (const [path, sessionId] of sessionByPath) outdated?.set(path, sessionId);
}

/**
 * A restart loads these files again. Returns the session of each file, without those that were outdated already:
 * their rows may still be from another version.
 */
export async function markSessionFilesOutdated(conn: DuckDBConnection, sessionIds: string[]): Promise<Map<string, string>> {
  if (sessionIds.length === 0) return new Map();
  const files = `FROM files WHERE indexed_at IS NOT NULL AND session_id IN (${sessionIds.map(sqlString).join(', ')})`;
  const rows = await queryRows(conn, `SELECT path, session_id ${files}`);
  await conn.run(`UPDATE files SET indexed_at = NULL WHERE path IN (SELECT path ${files})`);
  return new Map(rows.map((r) => [String(r.path), String(r.session_id)]));
}

async function cannotBeRead(path: string, connectorId: string | null): Promise<boolean> {
  const connector = connectorById(connectorId);
  const compressed = connector.compressedFile?.(path);
  if (!compressed) return isUnreadable(storedPath(connector, path));
  return compressed.read().then(() => false, () => true);
}

/**
 * Has the files of these sessions that cannot be read now loaded again once they can. File edits are extracted from
 * the files, so the ones of such a file are gone although its rows are still there.
 */
export async function markUnreadableFilesOutdated(conn: DuckDBConnection, sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  const files = await queryRows(
    conn,
    `SELECT path, session_id, connector_id FROM files WHERE indexed_at IS NOT NULL AND session_id IN (${sessionIds.map(sqlString).join(', ')})`,
  );
  const unreadable = new Map<string, string>();
  for (const r of files) {
    const path = String(r.path);
    const connectorId = r.connector_id != null ? String(r.connector_id) : null;
    if (await cannotBeRead(path, connectorId)) unreadable.set(path, String(r.session_id));
  }
  if (unreadable.size === 0) return;
  const withEdits = await queryRows(
    conn,
    `SELECT DISTINCT file_path FROM events
     WHERE file_path IN (${[...unreadable.keys()].map(sqlString).join(', ')})
       AND list_has_any(string_split(tool_names, ','), ['Edit', 'MultiEdit', 'Write'])`,
  );
  const paths = withEdits.map((r) => String(r.file_path));
  if (paths.length === 0) return;
  await conn.run(`UPDATE files SET indexed_at = NULL WHERE path IN (${paths.map(sqlString).join(', ')})`);
  const outdated = outdatedByConnection.get(conn);
  for (const path of paths) outdated?.set(path, unreadable.get(path)!);
}
