import type { InsightFinding } from '@claudescope/shared';
import { isZeroRated } from '@claudescope/shared';
import { queryRows } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { hasSubagentInvocationSignal } from '../agents/capabilities.js';
import { costSumSql, usageRowsSql } from '../../db/counting-rules.js';
import { ratesFor } from '../pricing/rates.js';
import {
  countByWeek,
  EVIDENCE_CAP,
  isoSql,
  optStr,
  plural,
  scopedCte,
  targetsOf,
  weekSql,
  weeklySeries,
  type Detector,
  type InsightContext,
} from './context.js';

const MIN_COST_USD = 5;
const MIN_SESSIONS = 3;
const MIN_ALT_SESSIONS = 3;

interface ModelUsage {
  sessionId: string;
  title: string | null;
  startedAt: string | null;
  week: string | null;
  model: string;
  edited: boolean;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

async function usageByModel(ctx: InsightContext): Promise<ModelUsage[]> {
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx, ['started_at'])},
     edited AS (SELECT DISTINCT session_id FROM file_edits WHERE edit_canonical)
     SELECT e.session_id, sc.title, ${isoSql('sc.started_at')} AS started_at, ${weekSql(ctx, 'sc.started_at')} AS week,
            COALESCE(e.pricing_model, e.model) AS model,
            (ed.session_id IS NOT NULL) AS edited,
            ${costSumSql('sum(e.cost_usd)')} AS cost, sum(e.input_tokens) AS input, sum(e.output_tokens) AS output,
            sum(e.cache_read_tokens) AS cache_read, sum(e.cache_write_tokens) AS cache_write
     FROM events e
     JOIN scoped sc ON e.session_id = sc.id
     LEFT JOIN edited ed ON ed.session_id = e.session_id
     WHERE e.type = 'assistant' AND ${usageRowsSql()} AND COALESCE(e.pricing_model, e.model) IS NOT NULL
     GROUP BY ALL
     ORDER BY e.session_id, model`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'insights-model-fit');
    return {
      sessionId: rd.str('session_id'),
      title: optStr(rd, 'title'),
      startedAt: optStr(rd, 'started_at'),
      week: optStr(rd, 'week'),
      model: rd.str('model'),
      edited: rd.bool('edited'),
      costUsd: rd.num('cost', 0),
      input: rd.num('input', 0),
      output: rd.num('output', 0),
      cacheRead: rd.num('cache_read', 0),
      cacheWrite: rd.num('cache_write', 0),
    };
  });
}

function repriced(ctx: InsightContext, rows: ModelUsage[], model: string): number {
  const r = ratesFor(model, ctx.pricing);
  return rows.reduce(
    (sum, u) =>
      sum + (u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead + u.cacheWrite * r.cacheWrite) / 1e6,
    0,
  );
}

export function modelFitFindings(ctx: InsightContext, usage: ModelUsage[]): InsightFinding[] {
  const sessionsByModel = new Map<string, Set<string>>();
  for (const u of usage) {
    if (isZeroRated(ratesFor(u.model, ctx.pricing))) continue;
    const set = sessionsByModel.get(u.model) ?? new Set<string>();
    set.add(u.sessionId);
    sessionsByModel.set(u.model, set);
  }
  const byOutputRate = [...sessionsByModel.keys()].sort(
    (a, b) => ratesFor(b, ctx.pricing).output - ratesFor(a, ctx.pricing).output || a.localeCompare(b),
  );
  const top = byOutputRate[0];
  if (!top) return [];

  const noEdit = usage.filter((u) => u.model === top && !u.edited).sort((a, b) => b.costUsd - a.costUsd);
  const cost = noEdit.reduce((n, u) => n + u.costUsd, 0);
  const sessions = new Set(noEdit.map((u) => u.sessionId));
  if (cost < MIN_COST_USD || sessions.size < MIN_SESSIONS) return [];

  const topRate = ratesFor(top, ctx.pricing).output;
  const alt = [...byOutputRate]
    .reverse()
    .find((m) => ratesFor(m, ctx.pricing).output < topRate && (sessionsByModel.get(m)?.size ?? 0) >= MIN_ALT_SESSIONS);
  const savings = alt ? Math.max(0, cost - repriced(ctx, noEdit, alt)) : undefined;
  const cheaper = alt ?? 'a cheaper model';
  const delegate = hasSubagentInvocationSignal(ctx.connector.id);

  return [
    {
      detector: 'model-fit',
      severity: cost >= 50 ? 'high' : cost >= 15 ? 'medium' : 'low',
      title: `$${cost.toFixed(2)} on ${top} in ${plural(sessions.size, 'session')} that changed no files`,
      detail: `${top} is this harness's most expensive model; these sessions read, searched or answered without editing a file.`,
      suggestion: delegate
        ? `Run research and review sessions on ${cheaper}, or keep ${top} for the main thread and delegate reads and searches to a subagent on ${cheaper}.`
        : `Start research and question sessions on ${cheaper}.`,
      occurrences: noEdit.length,
      sessions: sessions.size,
      weekly: weeklySeries(ctx.weeks, countByWeek(noEdit.flatMap((u) => (u.week ? [u.week] : [])))),
      ...(savings !== undefined
        ? {
            estimatedSavings: {
              costUsd: Math.round(savings * 100) / 100,
              basis: `the same tokens priced at ${alt}'s list rates; a cheaper model may need more tokens`,
            },
          }
        : {}),
      evidence: noEdit.slice(0, EVIDENCE_CAP).map((u) => ({
        sessionId: u.sessionId,
        ...(u.startedAt ? { ts: u.startedAt } : {}),
        ...(u.title ? { title: u.title } : {}),
        detail: `$${u.costUsd.toFixed(2)} on ${top}`,
      })),
      targets: [
        ...targetsOf(ctx, ['settings']).map((t) => ({ ...t, note: 'model' })),
        ...targetsOf(ctx, ['subagents']),
      ],
    },
  ];
}

export const modelFit: Detector = {
  id: 'model-fit',
  unavailable: () => null,
  run: async (ctx) => modelFitFindings(ctx, await usageByModel(ctx)),
};
