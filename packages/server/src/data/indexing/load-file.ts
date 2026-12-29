import type { DuckDBConnection } from '@duckdb/node-api';
import type { AgentConnector } from '../../connectors/types.js';
import { STAGE_DB, getLoaderConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { EVENT_COLUMNS } from '../../db/event-columns.js';
import { EVENTS_ALIAS, PRICED_MODEL, RATES_ALIAS } from './cost-sql.js';
import { fileMachinesOf } from '../projects/machines.js';
import type { MachineFile } from './mirror-scan.js';

async function deleteTitlesAndPrLinks(conn: DuckDBConnection, path: string): Promise<void> {
  const p = sqlString(path);
  // Another file of the session, such as the main transcript of a subagent run, may have supplied these.
  const onlyHere = `
    SELECT session_id FROM events
    WHERE session_id IN (SELECT session_id FROM events WHERE file_path = ${p})
    GROUP BY session_id HAVING bool_and(file_path = ${p})`;
  await conn.run(`DELETE FROM titles   WHERE session_id IN (${onlyHere})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (${onlyHere})`);
}

export async function deleteFileRows(conn: DuckDBConnection, path: string): Promise<void> {
  const p = sqlString(path);
  await deleteTitlesAndPrLinks(conn, path);
  await conn.run(`DELETE FROM events WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM files WHERE path = ${p}`);
  fileMachinesOf(conn)?.delete(path);
}

function machineOutranks(a: string, b: string, localId: string): boolean {
  if (a === b) return false;
  if (a === localId) return true;
  if (b === localId) return false;
  return a < b;
}

const pairValue = (filePath: string, sessionId: string): string =>
  `(${sqlString(filePath)}, ${sqlString(sessionId)})`;

interface Shadowing {
  lost: string[];
  beaten: Map<string, string[]>;
}

async function resolveShadowing(
  conn: DuckDBConnection,
  staged: { events: string; aux: string[] },
  filePath: string,
  machineId: string,
  localId: string,
): Promise<Shadowing> {
  const stagedIds = [staged.events, ...staged.aux]
    .map((table) => `SELECT session_id FROM ${table}`)
    .join(' UNION ');
  const rows = await queryRows(
    conn,
    `
    SELECT DISTINCT e.session_id, e.file_path, f.machine_id,
      e.session_id IN (SELECT session_id FROM ${staged.events}) AS has_events
    FROM events e JOIN files f ON f.path = e.file_path
    WHERE e.file_path <> ${sqlString(filePath)}
      AND f.machine_id IS DISTINCT FROM ${sqlString(machineId)}
      AND e.session_id IN (
        SELECT session_id FROM (${stagedIds})
        WHERE session_id IS NOT NULL AND session_id <> ''
      )
    `,
  );
  const lost = new Set<string>();
  const beaten = new Map<string, string[]>();
  for (const r of rows) {
    const sessionId = String(r.session_id);
    if (machineOutranks(String(r.machine_id ?? ''), machineId, localId)) {
      lost.add(sessionId);
    } else if (r.has_events) {
      beaten.set(sessionId, [...(beaten.get(sessionId) ?? []), String(r.file_path)]);
    }
  }
  for (const sessionId of lost) beaten.delete(sessionId);
  return { lost: [...lost], beaten };
}

function eventColumnsSql(costExpr: string): string {
  const computed: Record<string, string> = {
    cost_usd: costExpr,
    usage_canonical: 'TRUE',
    doc_id: `hash(${EVENTS_ALIAS}.file_path, ${EVENTS_ALIAS}.uuid)`,
  };
  return EVENT_COLUMNS.map((c) => `${computed[c.name] ?? `${EVENTS_ALIAS}.${c.name}`} AS ${c.name}`).join(', ');
}

export interface LoadedFile {
  /** Sessions left to another machine's copy, and sessions taken from one, whose rows are gone. */
  lost: string[];
  beaten: string[];
  /** Sessions the file had rows of before the load, and the ones it has rows of now. */
  previous: string[];
  stored: string[];
  /** Billed calls the file no longer holds, so that another file's copy may count instead. */
  lostCalls: string[];
}

async function firstColumn(conn: DuckDBConnection, sql: string): Promise<string[]> {
  return (await queryRows(conn, sql)).map((r) => String(Object.values(r)[0] ?? ''));
}

export async function loadFile(
  conn: DuckDBConnection,
  connector: AgentConnector,
  file: MachineFile,
  costExpr: string,
  localId: string,
  shadowCheck: boolean,
): Promise<LoadedFile> {
  const path = sqlString(file.path);
  await connector.prepare?.(file.path);

  // Stage before deleting old rows because a transaction would also capture concurrent HTTP queries.
  const loader = await getLoaderConnection();
  const stagedEvents = `${STAGE_DB}.events`;
  const stagedTitles = `${STAGE_DB}.titles`;
  const stagedPrLinks = `${STAGE_DB}.pr_links`;
  const stagedCompactions = `${STAGE_DB}.compactions`;

  await loader.run(`
    CREATE OR REPLACE TABLE ${stagedEvents} AS
    SELECT
      ${eventColumnsSql(costExpr)}
    FROM (
      ${connector.eventsProjectionSql(file.path)}
    ) AS ev
    -- Guardian usage rows price at the PARENT thread's model (pricing_model),
    -- never their own unpriceable codex-auto-review id — see buildCostExpr.
    LEFT JOIN pricing_rates ${RATES_ALIAS} ON ${RATES_ALIAS}.model = ${PRICED_MODEL}
  `);

  const aux = connector.auxProjections(file.path);
  if (aux.titles) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedTitles} AS SELECT * FROM (${aux.titles}) AS t(session_id)`);
  }
  if (aux.prLinks) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedPrLinks} AS SELECT * FROM (${aux.prLinks}) AS p(session_id)`);
  }
  if (aux.compactions) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedCompactions} AS ${aux.compactions}`);
  }

  const shadowing: Shadowing = shadowCheck
    ? await resolveShadowing(
        conn,
        {
          events: stagedEvents,
          aux: [...(aux.titles ? [stagedTitles] : []), ...(aux.prLinks ? [stagedPrLinks] : [])],
        },
        file.path,
        file.machineId,
        localId,
      )
    : { lost: [], beaten: new Map() };
  if (shadowing.lost.length > 0) {
    const ids = shadowing.lost.map(sqlString).join(', ');
    await conn.run(`DELETE FROM ${stagedEvents} WHERE session_id IN (${ids})`);
    if (aux.titles) await conn.run(`DELETE FROM ${stagedTitles} WHERE session_id IN (${ids})`);
    if (aux.prLinks) await conn.run(`DELETE FROM ${stagedPrLinks} WHERE session_id IN (${ids})`);
    if (aux.compactions) await conn.run(`DELETE FROM ${stagedCompactions} WHERE session_id IN (${ids})`);
  }
  const beatenPairs = [...shadowing.beaten].flatMap(([sessionId, paths]) =>
    paths.map((p) => pairValue(p, sessionId)),
  );

  const previous = await firstColumn(
    conn,
    `SELECT session_id FROM events WHERE file_path = ${path}
     UNION SELECT session_id FROM compactions WHERE file_path = ${path}
     UNION SELECT session_id FROM files WHERE path = ${path} AND session_id IS NOT NULL`,
  );
  const lostCalls = await firstColumn(
    conn,
    `SELECT message_id FROM events WHERE file_path = ${path} AND message_id IS NOT NULL
     EXCEPT SELECT message_id FROM ${stagedEvents}`,
  );
  const stagedTables = [
    stagedEvents,
    ...(aux.titles ? [stagedTitles] : []),
    ...(aux.prLinks ? [stagedPrLinks] : []),
    ...(aux.compactions ? [stagedCompactions] : []),
  ];
  const stored = await firstColumn(conn, stagedTables.map((t) => `SELECT session_id FROM ${t}`).join(' UNION '));

  await deleteTitlesAndPrLinks(conn, file.path);
  await conn.run(`DELETE FROM events WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${path}`);
  if (beatenPairs.length > 0) {
    const won = [...shadowing.beaten.keys()].map(sqlString).join(', ');
    await conn.run(`DELETE FROM titles   WHERE session_id IN (${won})`);
    await conn.run(`DELETE FROM pr_links WHERE session_id IN (${won})`);
    const beaten = `(VALUES ${beatenPairs.join(', ')}) AS b(file_path, session_id)`;
    await conn.run(
      `DELETE FROM events USING ${beaten} WHERE events.file_path = b.file_path AND events.session_id = b.session_id`,
    );
    await conn.run(
      `DELETE FROM compactions USING ${beaten} WHERE compactions.file_path = b.file_path AND compactions.session_id = b.session_id`,
    );
    await conn.run(`
      INSERT INTO shadowed_sessions (file_path, session_id)
      SELECT b.file_path, b.session_id FROM ${beaten}
      WHERE NOT EXISTS (
        SELECT 1 FROM shadowed_sessions s WHERE s.file_path = b.file_path AND s.session_id = b.session_id
      )
    `);
    const beatenPaths = [...new Set([...shadowing.beaten.values()].flat())].map(sqlString).join(', ');
    await conn.run(`
      UPDATE files SET
        session_id = (SELECT e.session_id FROM events e WHERE e.file_path = files.path ORDER BY e.session_id LIMIT 1),
        project_cwd = (SELECT e.cwd FROM events e WHERE e.file_path = files.path AND e.cwd IS NOT NULL ORDER BY e.ts NULLS LAST, e.uuid LIMIT 1)
      WHERE path IN (${beatenPaths})
    `);
  }
  if (shadowing.lost.length > 0) {
    await conn.run(
      `INSERT INTO shadowed_sessions (file_path, session_id) VALUES ${shadowing.lost.map((s) => pairValue(file.path, s)).join(', ')}`,
    );
  }
  await conn.run(`INSERT INTO events BY NAME SELECT * FROM ${stagedEvents}`);
  if (aux.titles) {
    await conn.run(`INSERT OR REPLACE INTO titles (session_id, title) SELECT * FROM ${stagedTitles}`);
  }
  if (aux.prLinks) {
    await conn.run(
      `INSERT OR REPLACE INTO pr_links (session_id, pr_number, pr_repository, pr_url) SELECT * FROM ${stagedPrLinks}`,
    );
  }
  if (aux.compactions) {
    await conn.run(`INSERT INTO compactions SELECT * FROM ${stagedCompactions}`);
  }
  return { lost: shadowing.lost, beaten: [...shadowing.beaten.keys()], previous, stored, lostCalls };
}

export async function releaseShadowedCopies(conn: DuckDBConnection, sessionIds: string[]): Promise<string[]> {
  const ids = sessionIds.filter((s) => s.length > 0);
  if (ids.length === 0) return [];
  const rows = await queryRows(
    conn,
    `
    SELECT DISTINCT s.file_path FROM shadowed_sessions s
    WHERE s.session_id IN (${ids.map(sqlString).join(', ')})
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.session_id)
    `,
  );
  const paths = rows.map((r) => String(r.file_path));
  if (paths.length > 0) {
    await conn.run(`UPDATE files SET mtime_ms = -1 WHERE path IN (${paths.map(sqlString).join(', ')})`);
  }
  return paths;
}
