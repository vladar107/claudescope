import type { SessionMeta, SessionSort, SessionsQuery } from '@claudescope/shared';
import { getConnection, queryRows, sqlLikeEscape, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { RawQuery } from '../../params.js';
import { machineFilter, projectFilter } from '../analytics/scope.js';
import { withSecretScans } from '../secrets/session-secrets.js';
import { rowToSessionMeta } from './meta.js';

function clampInt(raw: string | undefined, dflt: number, min: number, max: number): number {
  const n = raw === undefined ? dflt : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

const DEFAULT_SESSIONS_LIMIT = 50;
const MAX_SESSIONS_LIMIT = 500;
const MAX_SESSIONS_OFFSET = 1_000_000;

const SORT_SQL: Record<SessionSort, string> = {
  recent: 'ended_at DESC NULLS LAST, id',
  oldest: 'started_at ASC NULLS LAST, id',
  tokens: 'total_tokens DESC, id',
  cost: 'total_cost_usd DESC, id',
  messages: 'message_count DESC, id',
  context: 'context_tokens DESC NULLS LAST, id',
};

export async function listSessions(query: RawQuery<SessionsQuery>): Promise<{ rows: SessionMeta[]; total: number }> {
  const conn = await getConnection();
  const { project, sort, q, agent, branch, surface } = query;
  const limit = clampInt(query.limit, DEFAULT_SESSIONS_LIMIT, 1, MAX_SESSIONS_LIMIT);
  const offset = clampInt(query.offset, 0, 0, MAX_SESSIONS_OFFSET);

  const where: string[] = [];
  if (agent) {
    where.push(`connector_id = ${sqlString(agent)}`);
  }
  if (branch) {
    where.push(`git_branch = ${sqlString(branch)}`);
  }
  if (surface) {
    where.push(`surface = ${sqlString(surface)}`);
  }
  if (project) where.push(await projectFilter(conn, project));
  const machine = machineFilter(query.machine);
  if (machine) where.push(machine);
  if (q && q.trim()) {
    const pattern = sqlString('%' + sqlLikeEscape(q.toLowerCase()) + '%');
    const like = (col: string): string => `lower(COALESCE(${col}, '')) LIKE ${pattern} ESCAPE '\\'`;
    where.push(`(${['title', 'git_branch', 'id', 'models'].map(like).join(' OR ')})`);
  }

  const sortKey: SessionSort = Object.hasOwn(SORT_SQL, sort ?? '')
    ? (sort as SessionSort)
    : 'recent';
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [countRow] = await queryRows(conn, `SELECT count(*) AS total FROM sessions ${whereSql}`);
  const total = countRow ? readRow(countRow, 'sessions total').num('total') : 0;

  const rows = await queryRows(
    conn,
    `SELECT * FROM sessions ${whereSql} ORDER BY ${SORT_SQL[sortKey]} LIMIT ${limit} OFFSET ${offset}`,
  );
  return { rows: await withSecretScans(rows.map(rowToSessionMeta)), total };
}

export async function sessionRow(id: string): Promise<Record<string, unknown> | undefined> {
  const rows = await queryRows(await getConnection(), `SELECT * FROM sessions WHERE id = ${sqlString(id)}`);
  return rows[0];
}
