/**
 * GET /api/analytics/insights — ranked, evidence-backed findings for ONE
 * harness (`agent` is required: a finding must name one harness's config
 * file). Default window: the last 30 local calendar days ending now; bounds
 * apply to the session start, as in the other session-atomic analytics.
 * See `data/insights/` for the detectors.
 */

import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { InsightsResponse } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { analyticsTimeZone } from '../data/analytics-scope.js';
import { computeInsights } from '../data/insights/index.js';
import { connectors } from '../connectors/registry.js';
import { BadRequestError, timestampParam } from '../params.js';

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

export async function registerInsightsRoute(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: { agent?: string; project?: string; from?: string; to?: string; timeZone?: string; machine?: string };
  }>('/api/analytics/insights', async (req): Promise<InsightsResponse> => {
    const { agent, project, machine } = req.query;
    const connector = connectors.find((c) => c.id === agent);
    if (!connector) {
      throw new BadRequestError(`agent must be one of ${connectors.map((c) => c.id).join(', ')}`);
    }
    const conn = await getConnection();
    const timeZone = await analyticsTimeZone(conn, req.query.timeZone);
    const now = new Date();
    const from = timestampParam(req.query.from, 'from') ?? (await defaultFrom(conn, timeZone, now));
    const to = timestampParam(req.query.to, 'to') ?? now.toISOString();
    return computeInsights(conn, connector, { from, to, timeZone, project, machine });
  });
}
