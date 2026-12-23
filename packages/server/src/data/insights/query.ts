import type { DuckDBConnection } from '@duckdb/node-api';
import type { InsightsResponse, InsightsQuery } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { analyticsTimeZone } from '../analytics/scope.js';
import { computeInsights } from './index.js';
import { connectors } from '../../connectors/registry.js';
import { BadRequestError, timestampParam, type RawQuery } from '../../params.js';

const DEFAULT_DAYS = 30;

async function defaultFrom(conn: DuckDBConnection, timeZone: string, now: Date): Promise<string> {
  const rows = await queryRows(
    conn,
    `SELECT strftime(
       timezone(${sqlString(timeZone)}, ${sqlString(now.toISOString())}::TIMESTAMPTZ) - INTERVAL ${DEFAULT_DAYS - 1} DAY,
       '%Y-%m-%d'
     ) AS day`,
  );
  return readRow(rows[0] ?? {}, 'insights-default-range').str('day');
}

export async function analyticsInsights(query: RawQuery<InsightsQuery>): Promise<InsightsResponse> {
  const { agent, project, machine } = query;
  const connector = connectors.find((c) => c.id === agent);
  if (!connector) {
    throw new BadRequestError(`agent must be one of ${connectors.map((c) => c.id).join(', ')}`);
  }
  const conn = await getConnection();
  const timeZone = await analyticsTimeZone(conn, query.timeZone);
  const now = new Date();
  const from = timestampParam(query.from, 'from') ?? (await defaultFrom(conn, timeZone, now));
  const to = timestampParam(query.to, 'to') ?? now.toISOString();
  return computeInsights(conn, connector, { from, to, timeZone, project, machine });
}
