import type { DuckDBConnection } from '@duckdb/node-api';
import type { AgentConnector, AuxProjections } from '../../connectors/types.js';
import { STAGE_DB, getLoaderConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { EVENT_COLUMNS } from '../../db/event-columns.js';
import { EVENTS_ALIAS, PRICED_MODEL, RATES_ALIAS } from './cost-sql.js';
import { fileMachinesOf } from '../projects/machines.js';
import { tryScanFile } from '../secrets/scan.js';
import { addFindings, awaitScan, forgetSecrets, replaceFindings } from '../secrets/store.js';
import { forgetReadPositions } from './read-position.js';
import type { MachineFile } from './mirror-scan.js';

async function deleteTitlesAndPrLinks(conn: DuckDBConnection, path: string, { reload }: { reload: boolean }): Promise<void> {
  const p = sqlString(path);
  // Another file of the session, such as the main transcript of a subagent run, may have supplied these.
  const sessionsWhereAll = (condition: string): string => `
    SELECT session_id FROM events
    WHERE session_id IN (SELECT session_id FROM events WHERE file_path = ${p})
    GROUP BY session_id HAVING bool_and(${condition})`;
  const onlyHere = sessionsWhereAll(`file_path = ${p}`);
  // A subagent's file has no title. It keeps that of a main transcript that is gone, not one that the transcript lost.
  const noOtherTitle = reload ? sessionsWhereAll(`file_path = ${p} OR COALESCE(is_sidechain, FALSE)`) : onlyHere;
  await conn.run(`DELETE FROM titles   WHERE session_id IN (${noOtherTitle})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (${onlyHere})`);
}

export async function deleteFileRows(conn: DuckDBConnection, path: string): Promise<void> {
  const p = sqlString(path);
  await forgetReadPositions(conn, [path]);
  await forgetFileSize(conn, path);
  await deleteTitlesAndPrLinks(conn, path, { reload: false });
  await conn.run(`DELETE FROM events WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${p}`);
  await forgetSecrets(conn, path);
  await conn.run(`DELETE FROM files WHERE path = ${p}`);
  fileMachinesOf(conn)?.delete(path);
}

/** Until a load completes, no version of the file counts as unchanged. By its size, because Live needs its time. */
async function forgetFileSize(conn: DuckDBConnection, path: string): Promise<void> {
  await conn.run(`UPDATE files SET size_bytes = -1 WHERE path = ${sqlString(path)}`);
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
  /** How many events the load wrote. */
  written: number;
  /** Files that the rows need and that could not be read. */
  unread: string[];
}

async function firstColumn(conn: DuckDBConnection, sql: string): Promise<string[]> {
  return (await queryRows(conn, sql)).map((r) => String(Object.values(r)[0] ?? ''));
}

const stagedTranscript = `${STAGE_DB}.transcript`;
const stagedEvents = `${STAGE_DB}.events`;
const stagedTitles = `${STAGE_DB}.titles`;
const stagedPrLinks = `${STAGE_DB}.pr_links`;
const stagedCompactions = `${STAGE_DB}.compactions`;

/** `addedLines` holds the lines that were added to the file. Without it, the whole file is read. */
async function stage(
  connector: AgentConnector,
  filePath: string,
  costExpr: string,
  addedLines?: string,
): Promise<AuxProjections> {
  const loader = await getLoaderConnection();
  const source = connector.transcriptSql ? stagedTranscript : undefined;
  if (connector.transcriptSql) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedTranscript} AS ${connector.transcriptSql(addedLines ?? filePath)}`);
  }

  await loader.run(`
    CREATE OR REPLACE TABLE ${stagedEvents} AS
    SELECT
      ${eventColumnsSql(costExpr)}
    FROM (
      ${connector.eventsProjectionSql(filePath, source)}
    ) AS ev
    -- Guardian usage rows price at the PARENT thread's model (pricing_model),
    -- never their own unpriceable codex-auto-review id — see buildCostExpr.
    LEFT JOIN pricing_rates ${RATES_ALIAS} ON ${RATES_ALIAS}.model = ${PRICED_MODEL}
  `);

  const aux = connector.auxProjections(filePath, source);
  if (aux.titles) {
    // In added lines a session without a title can mean that its earlier title counts no more.
    const titled = addedLines ? '' : 'WHERE title IS NOT NULL';
    await loader.run(
      `CREATE OR REPLACE TABLE ${stagedTitles} AS SELECT * FROM (${aux.titles}) AS t(session_id, title) ${titled}`,
    );
  }
  if (aux.prLinks) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedPrLinks} AS SELECT * FROM (${aux.prLinks}) AS p(session_id)`);
  }
  if (aux.compactions) {
    await loader.run(`CREATE OR REPLACE TABLE ${stagedCompactions} AS ${aux.compactions}`);
  }
  if (source) await loader.run(`DROP TABLE ${stagedTranscript}`);
  return aux;
}

const stagedAux = (aux: AuxProjections): string[] => [
  ...(aux.titles ? [stagedTitles] : []),
  ...(aux.prLinks ? [stagedPrLinks] : []),
];

/** Also names the session of the last complete load, whose rows a failed load may have deleted. */
export async function sessionsOfFile(conn: DuckDBConnection, filePath: string): Promise<string[]> {
  const path = sqlString(filePath);
  return firstColumn(
    conn,
    `SELECT session_id FROM events WHERE file_path = ${path}
     UNION SELECT session_id FROM compactions WHERE file_path = ${path}
     UNION SELECT session_id FROM files WHERE path = ${path} AND session_id IS NOT NULL`,
  );
}

/** After a failed load: the session the file held, if the load got as far as deleting its rows. */
export async function sessionsWithLostRows(conn: DuckDBConnection, filePath: string): Promise<string[]> {
  const path = sqlString(filePath);
  return firstColumn(
    conn,
    `SELECT session_id FROM files WHERE path = ${path} AND session_id IS NOT NULL
     EXCEPT SELECT session_id FROM events WHERE file_path = ${path}`,
  );
}

/**
 * After a failed load: takes the file away from the session of its last load, if it holds only others now.
 * `known` is false when the file named no session, as when it could not be read.
 */
export async function detachRewrittenFile(
  conn: DuckDBConnection,
  connector: AgentConnector,
  filePath: string,
): Promise<{ known: boolean; detached: boolean }> {
  const path = sqlString(filePath);
  const [sessionId] = await firstColumn(
    conn,
    `SELECT session_id FROM files WHERE path = ${path} AND session_id IS NOT NULL`,
  );
  if (sessionId === undefined) return { known: true, detached: false };
  const { mainEvents, subagents } = await connector.loadSession(sessionId, [filePath], {
    resolveImages: false,
    imageChars: 0,
  });
  const held = new Set<string>();
  for (const event of [mainEvents, ...subagents.map((s) => s.events)].flat()) {
    if ('sessionId' in event && event.sessionId) held.add(event.sessionId);
  }
  if (held.size === 0 || held.has(sessionId)) return { known: held.size > 0, detached: false };
  // Without its time the file is read again even if its old version comes back.
  await conn.run(`UPDATE files SET session_id = NULL, mtime_ms = -1 WHERE path = ${path}`);
  return { known: true, detached: true };
}

/**
 * Adds the events of the lines that were added to a file, which `addedLines` holds. Returns null, with nothing
 * changed, when the file has to be loaded in full because these lines change more than that.
 */
export async function loadAddedLines(
  conn: DuckDBConnection,
  connector: AgentConnector,
  file: MachineFile,
  addedLines: string,
  costExpr: string,
  localId: string,
  shadowCheck: boolean,
  scanSecrets = false,
): Promise<LoadedFile | null> {
  const aux = await stage(connector, file.path, costExpr, addedLines);

  // The file's title, PR link and counted compactions also depend on its earlier lines.
  const changes = [
    ...(aux.titles ? [`SELECT session_id FROM (FROM ${stagedTitles} EXCEPT SELECT session_id, title FROM titles)`] : []),
    ...(aux.prLinks
      ? [`SELECT session_id FROM (FROM ${stagedPrLinks} EXCEPT SELECT session_id, pr_number, pr_repository, pr_url FROM pr_links)`]
      : []),
    ...(aux.compactions ? [`SELECT session_id FROM ${stagedCompactions}`] : []),
  ];
  if (changes.length > 0 && (await queryRows(conn, `${changes.join(' UNION ALL ')} LIMIT 1`)).length > 0) return null;
  if (shadowCheck) {
    const staged = { events: stagedEvents, aux: stagedAux(aux) };
    const { lost, beaten } = await resolveShadowing(conn, staged, file.path, file.machineId, localId);
    if (lost.length > 0 || beaten.size > 0) return null;
  }
  const scan = scanSecrets ? await tryScanFile(connector, file.path, addedLines) : null;

  const previous = await sessionsOfFile(conn, file.path);
  const stored = await firstColumn(conn, `SELECT DISTINCT session_id FROM ${stagedEvents}`);
  await forgetReadPositions(conn, [file.path]);
  await forgetFileSize(conn, file.path);
  const { rowsChanged } = await conn.run(`INSERT INTO events BY NAME SELECT * FROM ${stagedEvents}`);
  await addFindings(conn, file.path, scan?.findings ?? null);
  return { lost: [], beaten: [], previous, stored, lostCalls: [], written: rowsChanged, unread: [] };
}

export async function loadFile(
  conn: DuckDBConnection,
  connector: AgentConnector,
  file: MachineFile,
  costExpr: string,
  localId: string,
  shadowCheck: boolean,
  scanSecrets = false,
): Promise<LoadedFile> {
  const path = sqlString(file.path);
  const unread = (await connector.prepare?.(file.path)) ?? [];

  // Stage before deleting old rows because a transaction would also capture concurrent HTTP queries.
  const aux = await stage(connector, file.path, costExpr);
  // Of what was just prepared: a second attempt would miss the same text.
  const scan = scanSecrets ? await tryScanFile(connector, file.path, connector.secretScan.linesPath(file.path)) : null;

  const shadowing: Shadowing = shadowCheck
    ? await resolveShadowing(
        conn,
        { events: stagedEvents, aux: stagedAux(aux) },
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

  const previous = await sessionsOfFile(conn, file.path);
  const lostCalls = await firstColumn(
    conn,
    `SELECT message_id FROM events WHERE file_path = ${path} AND message_id IS NOT NULL
     EXCEPT SELECT message_id FROM ${stagedEvents}`,
  );
  const stagedTables = [stagedEvents, ...stagedAux(aux), ...(aux.compactions ? [stagedCompactions] : [])];
  const stored = await firstColumn(conn, stagedTables.map((t) => `SELECT session_id FROM ${t}`).join(' UNION '));

  await forgetReadPositions(conn, [file.path, ...[...shadowing.beaten.values()].flat()]);
  await forgetFileSize(conn, file.path);
  await awaitScan(conn, file.path);
  await deleteTitlesAndPrLinks(conn, file.path, { reload: true });
  await conn.run(`DELETE FROM events WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${path}`);
  if (beatenPairs.length > 0) {
    const beaten = `(VALUES ${beatenPairs.join(', ')}) AS b(file_path, session_id)`;
    // First, because after a crash only these rows tell that the other copy exists.
    await conn.run(`
      INSERT INTO shadowed_sessions (file_path, session_id)
      SELECT b.file_path, b.session_id FROM ${beaten}
      WHERE NOT EXISTS (
        SELECT 1 FROM shadowed_sessions s WHERE s.file_path = b.file_path AND s.session_id = b.session_id
      )
    `);
    const won = [...shadowing.beaten.keys()].map(sqlString).join(', ');
    await conn.run(`DELETE FROM titles   WHERE session_id IN (${won})`);
    await conn.run(`DELETE FROM pr_links WHERE session_id IN (${won})`);
    await conn.run(
      `DELETE FROM events USING ${beaten} WHERE events.file_path = b.file_path AND events.session_id = b.session_id`,
    );
    await conn.run(
      `DELETE FROM compactions USING ${beaten} WHERE compactions.file_path = b.file_path AND compactions.session_id = b.session_id`,
    );
    await conn.run(
      `DELETE FROM secret_findings USING ${beaten} WHERE secret_findings.file_path = b.file_path AND secret_findings.session_id = b.session_id`,
    );
    const beatenPaths = [...new Set([...shadowing.beaten.values()].flat())].map(sqlString).join(', ');
    await conn.run(`
      UPDATE files SET
        session_id = (SELECT e.session_id FROM events e WHERE e.file_path = files.path ORDER BY e.session_id LIMIT 1),
        project_cwd = (SELECT e.cwd FROM events e WHERE e.file_path = files.path AND e.cwd IS NOT NULL ORDER BY e.ts NULLS LAST, e.uuid LIMIT 1)
      WHERE path IN (${beatenPaths})
    `);
    await conn.run(`
      UPDATE secret_scans SET event_count = (SELECT count(*) FROM events e WHERE e.file_path = secret_scans.file_path)
      WHERE file_path IN (${beatenPaths})
    `);
  }
  if (shadowing.lost.length > 0) {
    await conn.run(
      `INSERT INTO shadowed_sessions (file_path, session_id) VALUES ${shadowing.lost.map((s) => pairValue(file.path, s)).join(', ')}`,
    );
  }
  const { rowsChanged } = await conn.run(`INSERT INTO events BY NAME SELECT * FROM ${stagedEvents}`);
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
  await replaceFindings(conn, file.path, scan?.findings ?? null, unread.length === 0);
  return {
    lost: shadowing.lost,
    beaten: [...shadowing.beaten.keys()],
    previous,
    stored,
    lostCalls,
    written: rowsChanged,
    unread,
  };
}

/** Without `sessionIds`, checks every shadowed session. */
export async function releaseShadowedCopies(conn: DuckDBConnection, sessionIds?: string[]): Promise<string[]> {
  const ids = sessionIds?.filter((s) => s.length > 0);
  if (ids?.length === 0) return [];
  // A shadowed copy that still has events was left by a load that stopped halfway, so it does not count as a winner.
  const rows = await queryRows(
    conn,
    `
    SELECT DISTINCT s.file_path FROM shadowed_sessions s
    WHERE ${ids ? `s.session_id IN (${ids.map(sqlString).join(', ')})` : 'TRUE'}
      AND NOT EXISTS (
        SELECT 1 FROM events e
        WHERE e.session_id = s.session_id
          AND (e.file_path, e.session_id) NOT IN (SELECT (file_path, session_id) FROM shadowed_sessions)
      )
    `,
  );
  const paths = rows.map((r) => String(r.file_path));
  if (paths.length > 0) {
    await conn.run(`UPDATE files SET mtime_ms = -1 WHERE path IN (${paths.map(sqlString).join(', ')})`);
  }
  return paths;
}
