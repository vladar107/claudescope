import type { DuckDBConnection } from '@duckdb/node-api';
import type {
  HarnessConfigKind,
  HarnessConfigTarget,
  InsightDetectorId,
  InsightFinding,
  InsightSeverity,
  InsightWeek,
  PricingConfig,
} from '@claudescope/shared';
import { sqlString } from '../../db/duckdb.js';
import type { RowReader } from '../../db/row.js';
import type { AgentConnector } from '../../connectors/types.js';
import { DEFAULT_CONNECTOR_ID } from '../agents/capabilities.js';
import { localTimestampSql } from '../analytics/scope.js';

export interface InsightContext {
  conn: DuckDBConnection;
  connector: AgentConnector;
  sessionFilters: string[];
  timeZone: string;
  fromInstant: string;
  weeks: string[];
  config: HarnessConfigTarget[];
  pricing: PricingConfig;
  sessionCount: number;
}

export interface Detector {
  id: InsightDetectorId;
  unavailable(connector: AgentConnector): string | null;
  run(ctx: InsightContext): Promise<InsightFinding[]>;
  /** What the findings may miss. */
  note?(ctx: InsightContext): Promise<string | null>;
}

export const EVIDENCE_CAP = 5;

export function connectorFilter(connectorId: string): string {
  return `COALESCE(connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)}) = ${sqlString(connectorId)}`;
}

export function inScopeSql(ctx: InsightContext, idCol: string): string {
  const where = [connectorFilter(ctx.connector.id), ...ctx.sessionFilters].join(' AND ');
  return `${idCol} IN (SELECT id FROM sessions WHERE ${where})`;
}

export function scopedCte(ctx: Pick<InsightContext, 'connector' | 'sessionFilters'>, cols: string[] = []): string {
  const select = ['id', 'title', ...cols].join(', ');
  const where = [connectorFilter(ctx.connector.id), ...ctx.sessionFilters].join(' AND ');
  return `WITH scoped AS (SELECT ${select} FROM sessions WHERE ${where})`;
}

export function weekSql(ctx: InsightContext, timestampSql: string): string {
  return `strftime(date_trunc('week', ${localTimestampSql(timestampSql, ctx.timeZone)}), '%Y-%m-%d')`;
}

export function isoSql(timestampSql: string): string {
  return `strftime(${timestampSql}, '%Y-%m-%dT%H:%M:%S.%gZ')`;
}

export function weeklySeries(weeks: string[], counts: Map<string, number>): InsightWeek[] {
  return weeks.map((week) => ({ week, count: counts.get(week) ?? 0 }));
}

export function countByWeek(keys: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
}

export function targetsOf(ctx: InsightContext, kinds: HarnessConfigKind[]): HarnessConfigTarget[] {
  return kinds.flatMap((k) => ctx.config.filter((t) => t.kind === k));
}

export function severityOf(value: number, medium: number, high: number): InsightSeverity {
  return value >= high ? 'high' : value >= medium ? 'medium' : 'low';
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function optStr(rd: RowReader, col: string): string | null {
  const v = rd.opt(col);
  return v == null ? null : String(v);
}
