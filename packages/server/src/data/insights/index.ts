/**
 * Per-harness insights (plan 0121): every detector run for ONE harness over a
 * window, ranked, with the detectors that can't run for it listed as such.
 *
 * A detector that throws is reported unavailable with a generic reason and
 * logged, so one broken query can't take the whole report down.
 */

import type { DuckDBConnection } from '@duckdb/node-api';
import type {
  InsightDetectorStatus,
  InsightFinding,
  InsightSeverity,
  InsightsResponse,
} from '@claudescope/shared';
import { INSIGHT_DETECTORS } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { AgentConnector } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { analyticsBoundSql, scopeFilters } from '../analytics-scope.js';
import { loadPricing } from '../pricing.js';
import { connectorFilter, type Detector, type InsightContext } from './context.js';
import { contextPressure } from './context-pressure.js';
import { deniedCalls } from './denied-calls.js';
import { interruptsDetector } from './interrupts.js';
import { modelFit } from './model-fit.js';
import { repeatedToolError } from './repeated-tool-error.js';
import { unusedMcp } from './unused-mcp.js';
import { unusedSkill, unusedSubagent } from './unused-extensions.js';

export const DETECTORS: Detector[] = [
  repeatedToolError,
  deniedCalls,
  interruptsDetector,
  contextPressure,
  modelFit,
  unusedSkill,
  unusedSubagent,
  unusedMcp,
];

const SEVERITY_RANK: Record<InsightSeverity, number> = { high: 0, medium: 1, low: 2 };

export interface InsightsScope {
  /** Date or ISO instant; both bounds are resolved before this is called. */
  from: string;
  to: string;
  timeZone: string;
  project?: string;
  machine?: string;
}

/** The window's start instant and the Monday of each local week it covers. */
async function windowFacts(
  conn: DuckDBConnection,
  scope: InsightsScope,
): Promise<{ fromInstant: string; weeks: string[] }> {
  const fromTs = analyticsBoundSql(scope.from, scope.timeZone);
  const toTs = scope.to.length === 10
    ? `timezone(${sqlString(scope.timeZone)}, ${sqlString(scope.to)}::TIMESTAMP)`
    : analyticsBoundSql(scope.to, scope.timeZone);
  const zone = sqlString(scope.timeZone);
  const rows = await queryRows(
    conn,
    `SELECT epoch_ms(${fromTs}) AS from_ms, strftime(w, '%Y-%m-%d') AS week
     FROM (SELECT 1) LEFT JOIN (
       SELECT unnest(generate_series(
         date_trunc('week', timezone(${zone}, ${fromTs})),
         date_trunc('week', timezone(${zone}, ${toTs})),
         INTERVAL 7 DAY
       )) AS w
     ) ON true
     ORDER BY w`,
  );
  const first = readRow(rows[0] ?? {}, 'insights-window');
  return {
    fromInstant: new Date(first.num('from_ms')).toISOString(),
    // A window that ends before it starts has no weeks (and no sessions).
    weeks: rows.flatMap((r) => {
      const week = readRow(r, 'insights-window').opt('week');
      return week == null ? [] : [String(week)];
    }),
  };
}

function rank(findings: InsightFinding[]): InsightFinding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      INSIGHT_DETECTORS.indexOf(a.detector) - INSIGHT_DETECTORS.indexOf(b.detector) ||
      b.occurrences - a.occurrences,
  );
}

export async function computeInsights(
  conn: DuckDBConnection,
  connector: AgentConnector,
  scope: InsightsScope,
): Promise<InsightsResponse> {
  const sessionFilters = await scopeFilters(conn, scope);
  const { fromInstant, weeks } = await windowFacts(conn, scope);
  const where = [connectorFilter(connector.id), ...sessionFilters].join(' AND ');
  const countRows = await queryRows(conn, `SELECT count(*) AS n FROM sessions WHERE ${where}`);
  const sessionCount = readRow(countRows[0] ?? {}, 'insights-count').num('n', 0);
  const config = connector.harnessConfig().map((t) => (t.scope === 'global' ? { ...t, path: contractHome(t.path) } : t));

  const ctx: InsightContext = {
    conn,
    connector,
    sessionFilters,
    timeZone: scope.timeZone,
    fromInstant,
    weeks,
    config,
    pricing: loadPricing(),
    sessionCount,
  };

  const detectors: InsightDetectorStatus[] = [];
  const findings: InsightFinding[] = [];
  for (const d of DETECTORS) {
    const reason = d.unavailable(connector);
    if (reason) {
      detectors.push({ detector: d.id, available: false, reason });
      continue;
    }
    try {
      findings.push(...(sessionCount > 0 ? await d.run(ctx) : []));
      detectors.push({ detector: d.id, available: true });
    } catch (err) {
      console.warn(`[insights] ${connector.id} ${d.id} failed:`, err);
      detectors.push({ detector: d.id, available: false, reason: 'The detector failed; see the server log.' });
    }
  }

  return {
    connectorId: connector.id,
    label: connector.label,
    from: scope.from,
    to: scope.to,
    sessions: sessionCount,
    findings: rank(findings),
    detectors,
    config,
  };
}
