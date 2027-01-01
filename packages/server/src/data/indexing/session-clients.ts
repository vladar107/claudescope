import type { DuckDBConnection } from '@duckdb/node-api';
import { connectors } from '../../connectors/registry.js';
import type { SessionClients } from '../../connectors/types.js';
import { queryRows, sqlString } from '../../db/duckdb.js';

type Stored = Record<string, SessionClients>;

const META_KEY = 'session_clients';

// The stored list, once the sessions on a connection agree with it. A pass without a change then needs no query.
const settled = new WeakMap<DuckDBConnection, string>();

const inList = (ids: string[]): string => `IN (${ids.map(sqlString).join(', ')})`;

/**
 * The surface each session STARTED from, so that a session resumed in another client stays in one filter bucket;
 * ties break on the value. Main-thread rows only, and never a fork copy: it repeats the origin's entrypoint at the
 * origin's timestamps, so a CLI session forked in the desktop app would otherwise read as started from cli.
 */
export const recordedSurfacesSql = (only: string[] | null): string => `
  SELECT session_id, arg_min(entrypoint, (ts IS NULL, ts, entrypoint)) AS surface
  FROM events
  WHERE entrypoint IS NOT NULL AND NOT is_sidechain AND forked_from_session_id IS NULL
    ${only ? `AND session_id ${inList(only)}` : ''}
  GROUP BY session_id`;

async function readStored(conn: DuckDBConnection): Promise<string> {
  const rows = await queryRows(conn, `SELECT value FROM meta WHERE key = ${sqlString(META_KEY)}`);
  return String(rows[0]?.value ?? '{}');
}

/**
 * Asks the connectors which sessions other apps list as theirs, and returns whether the client of any session
 * changed. Only that column is written, in one statement: rows that are deleted and derived again here would be
 * lost if the process stopped in between, as no file would be outdated.
 */
export async function refreshSessionClients(conn: DuckDBConnection): Promise<boolean> {
  const known = settled.get(conn);
  const before = known ?? (await readStored(conn));
  const clients = JSON.parse(before) as Stored;
  for (const { id, sessionClients } of connectors) {
    const found = sessionClients?.();
    if (found) clients[id] = found;
  }
  const now = JSON.stringify(clients);
  if (now === known) return false;
  // A write that fails below leaves the list and the sessions to be compared again.
  settled.delete(conn);
  if (now !== before) {
    await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(META_KEY)}, ${sqlString(now)})`);
  }
  let changed = false;
  for (const [agent, { client, insteadOf, sessionIds }] of Object.entries(clients)) {
    const listed = sessionIds.length > 0 ? `id ${inList(sessionIds)}` : 'FALSE';
    const affected = await queryRows(
      conn,
      `SELECT id FROM sessions WHERE connector_id = ${sqlString(agent)} AND (surface = ${sqlString(client)} OR ${listed})`,
    );
    if (affected.length === 0) continue;
    const ids = affected.map((r) => String(r.id));
    const stale = await queryRows(
      conn,
      `SELECT s.id, s.expected FROM (
         SELECT id, sessions.surface,
                CASE WHEN ${listed} AND r.surface LIKE ${sqlString(insteadOf)} THEN ${sqlString(client)} ELSE r.surface END AS expected
         FROM sessions LEFT JOIN (${recordedSurfacesSql(ids)}) r ON r.session_id = id
         WHERE id ${inList(ids)}
       ) s WHERE s.surface IS DISTINCT FROM s.expected`,
    );
    if (stale.length === 0) continue;
    const values = stale.map((r) => `(${sqlString(String(r.id))}, ${r.expected === null ? 'NULL' : sqlString(String(r.expected))})`);
    await conn.run(`
      UPDATE sessions SET surface = v.surface FROM (VALUES ${values.join(', ')}) AS v(id, surface) WHERE sessions.id = v.id
    `);
    changed = true;
  }
  settled.set(conn, now);
  return changed;
}

/** For rows that were just derived from the events. */
export async function applySessionClients(conn: DuckDBConnection, only: string[] | null): Promise<void> {
  const clients = JSON.parse(await readStored(conn)) as Stored;
  for (const [agent, { client, insteadOf, sessionIds }] of Object.entries(clients)) {
    if (sessionIds.length === 0) continue;
    await conn.run(`
      UPDATE sessions SET surface = ${sqlString(client)}
      WHERE connector_id = ${sqlString(agent)} AND surface LIKE ${sqlString(insteadOf)} AND id ${inList(sessionIds)}
        ${only ? `AND id ${inList(only)}` : ''}
    `);
  }
}
