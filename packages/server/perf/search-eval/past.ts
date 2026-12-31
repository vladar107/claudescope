import { homedir } from 'node:os';
import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from '../../src/db/duckdb.js';
import { projectIdFromCwd } from '../../src/data/projects/id.js';
import { searchLiteral, searchSessions } from '../../src/data/sessions/search.js';
import type { SearchCall } from './calls.js';

export const sqlList = (values: Iterable<string>): string => `(${[...values, ''].map(sqlString).join(', ')})`;

/** The sessions of a project id, or null for an unknown one. A synced project has a local path now, but a call
 *  names the project id of the machine it ran on. */
export async function projectSessions(conn: DuckDBConnection): Promise<(id: string) => string[] | null> {
  const byCwd = new Map<string, string[]>();
  for (const s of await queryRows(conn, 'SELECT id, project_cwd FROM sessions WHERE project_cwd IS NOT NULL')) {
    byCwd.set(String(s.project_cwd), [...(byCwd.get(String(s.project_cwd)) ?? []), String(s.id)]);
  }
  const meta = new Map((await queryRows(conn, 'SELECT key, value FROM meta')).map((r) => [String(r.key), String(r.value)]));
  const homes = [homedir(), ...Object.values(JSON.parse(meta.get('remote_homes') ?? '{}') as Record<string, string>)];
  const cwdOf = new Map<string, string>();
  for (const cwd of byCwd.keys()) {
    const home = homes.find((h) => cwd.startsWith(`${h}/`));
    if (home) for (const h of homes) cwdOf.set(projectIdFromCwd(h + cwd.slice(home.length)), cwd);
  }
  for (const link of JSON.parse(meta.get('project_links') ?? '[]') as { remoteCwd: string; localCwd: string | null }[]) {
    if (byCwd.has(link.localCwd ?? link.remoteCwd)) cwdOf.set(projectIdFromCwd(link.remoteCwd), link.localCwd ?? link.remoteCwd);
  }
  for (const cwd of byCwd.keys()) cwdOf.set(projectIdFromCwd(cwd), cwd);
  return (id) => byCwd.get(cwdOf.get(id) ?? '') ?? null;
}

async function appSearch({ query, literal, role }: SearchCall): Promise<string[]> {
  const type = role === 'user' || role === 'assistant' ? role : 'all';
  const results = await (literal ? searchLiteral : searchSessions)(query, type, undefined, undefined, 'plain');
  return results.map((r) => r.sessionId);
}

/** Runs `search` on an index that holds only what was written before `ts`, or everything for null, and finds only
 *  sessions of `inProject`. */
export async function asOf<T>(conn: DuckDBConnection, ts: string | null, inProject: string[] | null, search: () => Promise<T>): Promise<T> {
  const [db] = await queryRows(conn, 'SELECT current_database() AS name');
  const index = `"${String(db!.name)}".main`;
  const past = ts === null ? 'TRUE' : `ts < ${sqlString(ts)}::TIMESTAMPTZ AT TIME ZONE 'UTC'`;
  const ofPast = `doc_id IN (SELECT doc_id FROM ${index}.events WHERE ${past})`;
  // DuckDB finds a temporary view before the table of the same name, so the app's own queries read these.
  const views = {
    events: `SELECT rowid AS rowid, * FROM ${index}.events WHERE ${past}`,
    search_docs: `SELECT * FROM ${index}.search_docs WHERE ${ofPast}`,
    search_terms: `SELECT * FROM ${index}.search_terms WHERE ${ofPast}`,
    // Not a filter of the events: the word statistics count the messages of all projects.
    sessions: `SELECT * FROM ${index}.sessions ${inProject ? `WHERE id IN ${sqlList(inProject)}` : ''}`,
  };
  try {
    for (const [name, sql] of Object.entries(views)) await conn.run(`CREATE OR REPLACE TEMP VIEW ${name} AS ${sql}`);
    return await search();
  } finally {
    for (const name of Object.keys(views)) await conn.run(`DROP VIEW IF EXISTS temp.${name}`);
  }
}

/** The sessions that the app's search would have listed at the time of the call, in order. */
export const shippedSessions = (conn: DuckDBConnection, call: SearchCall, inProject: string[] | null): Promise<string[]> =>
  asOf(conn, call.ts, inProject, () => appSearch(call));

/** True when the replay lists the same sessions as the real search, once all messages count. */
export async function hasParity(conn: DuckDBConnection, call: SearchCall): Promise<boolean> {
  const replayed = await asOf(conn, null, null, () => appSearch(call));
  return replayed.join() === (await appSearch(call)).join();
}
