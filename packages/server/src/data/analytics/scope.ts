import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { BadRequestError, timestampParam } from '../../params.js';
import { projectIdFromCwd } from '../projects/id.js';

export interface AnalyticsScope {
  project?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  machine?: string;
}

export interface ScopeColumns {
  cwd?: string;
  ts?: string;
  machine?: string;
  sessionId?: string;
}

const NEVER_MATCHES = "'\\0'";
const UTC = 'UTC';
const OFFSET_SUFFIX_RE = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const validatedTimeZones = new Map<string, string>([[UTC.toLowerCase(), UTC]]);

export async function analyticsTimeZone(
  conn: DuckDBConnection,
  raw: string | undefined,
): Promise<string> {
  const value = raw?.trim() || UTC;
  const cached = validatedTimeZones.get(value.toLowerCase());
  if (cached) return cached;

  const rows = await queryRows(
    conn,
    `SELECT name
     FROM pg_timezone_names()
     WHERE lower(name) = lower(${sqlString(value)})
     ORDER BY name
     LIMIT 1`,
  );
  const name = rows[0]?.name;
  if (typeof name !== 'string' || name === '') {
    throw new BadRequestError(`timeZone must be a recognized IANA timezone (got '${value}')`);
  }
  validatedTimeZones.set(value.toLowerCase(), name);
  return name;
}

export function utcInstantSql(timestampSql: string): string {
  return `timezone('UTC', ${timestampSql})`;
}

export function localTimestampSql(timestampSql: string, timeZone: string): string {
  return `timezone(${sqlString(timeZone)}, ${utcInstantSql(timestampSql)})`;
}

export function analyticsBoundSql(value: string, timeZone: string): string {
  if (value.length > 10 && OFFSET_SUFFIX_RE.test(value)) {
    return `${sqlString(value)}::TIMESTAMPTZ`;
  }
  return `timezone(${sqlString(timeZone)}, ${sqlString(value)}::TIMESTAMP)`;
}

export async function resolveProjectCwd(
  conn: DuckDBConnection,
  projectId: string,
): Promise<string | null> {
  const cwds = await queryRows(
    conn,
    'SELECT DISTINCT project_cwd FROM sessions WHERE project_cwd IS NOT NULL',
  );
  return cwds.map((c) => String(c.project_cwd)).find((c) => projectIdFromCwd(c) === projectId) ?? null;
}

export async function projectFilter(
  conn: DuckDBConnection,
  projectId: string,
  cwdCol = 'project_cwd',
): Promise<string> {
  const match = await resolveProjectCwd(conn, projectId);
  return `${cwdCol} = ${match ? sqlString(match) : NEVER_MATCHES}`;
}

export function machineFilter(
  raw: unknown,
  cols: Pick<ScopeColumns, 'machine' | 'sessionId'> = {},
): string | null {
  if (raw === undefined || raw === '') return null;
  const value = typeof raw === 'string' ? sqlString(raw) : NEVER_MATCHES;
  if (cols.sessionId) return `${cols.sessionId} IN (SELECT id FROM sessions WHERE machine_id = ${value})`;
  return `${cols.machine ?? 'machine_id'} = ${value}`;
}

export async function scopeFilters(
  conn: DuckDBConnection,
  scope: AnalyticsScope,
  cols: ScopeColumns = {},
): Promise<string[]> {
  const cwdCol = cols.cwd ?? 'project_cwd';
  const tsCol = cols.ts ?? 'started_at';
  const from = timestampParam(scope.from, 'from');
  const to = timestampParam(scope.to, 'to');
  const timeZone = await analyticsTimeZone(conn, scope.timeZone);
  const filters: string[] = [];
  if (scope.project) filters.push(await projectFilter(conn, scope.project, cwdCol));
  const machine = machineFilter(scope.machine, cols);
  if (machine) filters.push(machine);
  if (from) filters.push(`${utcInstantSql(tsCol)} >= ${analyticsBoundSql(from, timeZone)}`);
  if (to) {
    filters.push(
      to.length === 10
        ? `${utcInstantSql(tsCol)} < timezone(${sqlString(timeZone)}, ${sqlString(to)}::TIMESTAMP + INTERVAL 1 DAY)`
        : `${utcInstantSql(tsCol)} <= ${analyticsBoundSql(to, timeZone)}`,
    );
  }
  return filters;
}
