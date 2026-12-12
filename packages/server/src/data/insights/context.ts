/**
 * What every insight detector shares: the harness, its sessions in scope, the
 * local calendar weeks of the window, and the harness's config targets.
 *
 * Insights are per harness by construction: `scopedCte` is the only way a
 * detector reaches sessions, and it always carries the connector filter.
 * Sessions are atomic, as in the other analytics routes: a session belongs to
 * the window its START falls in, and all of its rows count with it.
 */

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
import { DEFAULT_CONNECTOR_ID } from '../agent-capabilities.js';
import { localTimestampSql } from '../analytics-scope.js';

export interface InsightContext {
  conn: DuckDBConnection;
  connector: AgentConnector;
  /** Conditions over `sessions` (unaliased): window, project, machine. */
  sessionFilters: string[];
  timeZone: string;
  /** The window's start as an ISO instant. */
  fromInstant: string;
  /** Monday of every local week in the window, oldest first. */
  weeks: string[];
  config: HarnessConfigTarget[];
  pricing: PricingConfig;
  /** This harness's sessions in the window. */
  sessionCount: number;
}

export interface Detector {
  id: InsightDetectorId;
  /** Why the detector can't run for this harness, or null when it can. */
  unavailable(connector: AgentConnector): string | null;
  run(ctx: InsightContext): Promise<InsightFinding[]>;
}

/** Evidence items per finding. */
export const EVIDENCE_CAP = 5;

/** The connector condition over `sessions`, alias-free like the scope filters. */
export function connectorFilter(connectorId: string): string {
  return `COALESCE(connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)}) = ${sqlString(connectorId)}`;
}

/** A condition over a sessions id column: the harness's sessions in scope. */
export function inScopeSql(ctx: InsightContext, idCol: string): string {
  const where = [connectorFilter(ctx.connector.id), ...ctx.sessionFilters].join(' AND ');
  return `${idCol} IN (SELECT id FROM sessions WHERE ${where})`;
}

/** `WITH scoped AS (…)`: id and title of the harness's sessions in scope, plus `cols`. */
export function scopedCte(ctx: InsightContext, cols: string[] = []): string {
  const select = ['id', 'title', ...cols].join(', ');
  const where = [connectorFilter(ctx.connector.id), ...ctx.sessionFilters].join(' AND ');
  return `WITH scoped AS (SELECT ${select} FROM sessions WHERE ${where})`;
}

/** SQL for the local week (its Monday, `YYYY-MM-DD`) a stored UTC timestamp falls in. */
export function weekSql(ctx: InsightContext, timestampSql: string): string {
  return `strftime(date_trunc('week', ${localTimestampSql(timestampSql, ctx.timeZone)}), '%Y-%m-%d')`;
}

/** SQL for an ISO timestamp string of a stored UTC timestamp. */
export function isoSql(timestampSql: string): string {
  return `strftime(${timestampSql}, '%Y-%m-%dT%H:%M:%S.%gZ')`;
}

/** Every week of the window with its count, zero weeks included. */
export function weeklySeries(weeks: string[], counts: Map<string, number>): InsightWeek[] {
  return weeks.map((week) => ({ week, count: counts.get(week) ?? 0 }));
}

/** Count occurrences per week key. */
export function countByWeek(keys: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
}

/** The harness's config targets of the given kinds, in the order the kinds are asked. */
export function targetsOf(ctx: InsightContext, kinds: HarnessConfigKind[]): HarnessConfigTarget[] {
  return kinds.flatMap((k) => ctx.config.filter((t) => t.kind === k));
}

/** Severity from a count, by two thresholds. */
export function severityOf(value: number, medium: number, high: number): InsightSeverity {
  return value >= high ? 'high' : value >= medium ? 'medium' : 'low';
}

/** "1 session" / "3 sessions". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A nullable string column as `string | null`. */
export function optStr(rd: RowReader, col: string): string | null {
  const v = rd.opt(col);
  return v == null ? null : String(v);
}
