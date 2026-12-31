import type { DuckDBConnection } from '@duckdb/node-api';
import type {
  InsightDetectorStatus,
  InsightFinding,
  InsightSeverity,
  InsightsResponse,
} from '@claudescope/shared';
import { INSIGHT_DETECTORS, redactSecrets } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { AgentConnector } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { analyticsBoundSql, scopeFilters, type AnalyticsScope } from '../analytics/scope.js';
import { loadPricing } from '../pricing/rates.js';
import { connectorFilter, type Detector, type InsightContext } from './context.js';
import { contextPressure } from './context-pressure.js';
import { deniedCalls } from './denied-calls.js';
import { interruptsDetector } from './interrupts.js';
import { leakedSecrets } from './leaked-secrets.js';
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
  leakedSecrets,
];

const SEVERITY_RANK: Record<InsightSeverity, number> = { high: 0, medium: 1, low: 2 };

export type InsightsScope = AnalyticsScope & Required<Pick<AnalyticsScope, 'from' | 'to' | 'timeZone'>>;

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

// A session title can be the first words of the user.
function withoutSecrets(finding: InsightFinding): InsightFinding {
  const evidence = finding.evidence.map((e) => ({
    ...e,
    ...(e.title ? { title: redactSecrets(e.title) } : {}),
    ...(e.detail ? { detail: redactSecrets(e.detail) } : {}),
  }));
  return { ...finding, evidence };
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
      findings.push(...(sessionCount > 0 ? await d.run(ctx) : []).map(withoutSecrets));
      const note = sessionCount > 0 ? await d.note?.(ctx) : null;
      detectors.push({ detector: d.id, available: true, ...(note ? { note } : {}) });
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
