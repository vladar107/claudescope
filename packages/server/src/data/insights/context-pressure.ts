/**
 * `context-pressure`: sessions that run out of room. Three measurements, each
 * reported only where the harness records it (`COMPACTION_SIGNAL`,
 * `PROMPT_SIZED_USAGE`):
 *
 *  - compactions: share of sessions that compacted at least once;
 *  - full at the end: sessions whose last prompt filled most of the window;
 *  - start size: the median prompt of a session's FIRST response, which is
 *    the fixed cost every session pays (system prompt, instructions, tool and
 *    MCP schemas, skill descriptions) before any work happens.
 *
 * The window comes from pricing (`contextWindowFor`); a model with no known
 * window yields no full-at-end or start-size finding rather than a guess.
 */

import type { InsightEvidence, InsightFinding } from '@claudescope/shared';
import { queryRows } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { hasCompactionSignal, hasPromptSizedUsage } from '../agent-capabilities.js';
import { contextWindowFor } from '../pricing.js';
import { usageRowsSql } from '../analytics-metrics.js';
import {
  EVIDENCE_CAP,
  isoSql,
  optStr,
  plural,
  scopedCte,
  severityOf,
  targetsOf,
  weekSql,
  weeklySeries,
  type Detector,
  type InsightContext,
} from './context.js';

const MIN_SESSIONS = 3;
/** Compacting sessions as a share of all sessions before it is a finding. */
const COMPACTION_SHARE = 0.1;
/** A session ends "full" at this share of its window. */
const FULL_SHARE = 0.8;
/** The median start size as a share of the window before it is a finding. */
const START_SHARE = 0.15;
const MIN_START_SESSIONS = 5;

interface SessionContext {
  id: string;
  title: string | null;
  startedAt: string | null;
  week: string | null;
  compactions: number;
  contextTokens: number | null;
  contextModel: string | null;
  startTokens: number | null;
  startModel: string | null;
}

async function sessionContexts(ctx: InsightContext): Promise<SessionContext[]> {
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx, ['started_at', 'compaction_count', 'context_tokens', 'context_model'])},
     starts AS (
       SELECT e.session_id,
              arg_min(COALESCE(e.input_tokens, 0) + COALESCE(e.cache_read_tokens, 0) + COALESCE(e.cache_write_tokens, 0), e.ts) AS start_tokens,
              arg_min(e.model, e.ts) AS start_model
       FROM events e JOIN scoped sc ON e.session_id = sc.id
       WHERE e.type = 'assistant' AND NOT e.is_sidechain AND ${usageRowsSql()}
         AND COALESCE(e.input_tokens, 0) + COALESCE(e.cache_read_tokens, 0) + COALESCE(e.cache_write_tokens, 0) > 0
       GROUP BY e.session_id
     )
     SELECT sc.id, sc.title, ${isoSql('sc.started_at')} AS started_at, ${weekSql(ctx, 'sc.started_at')} AS week,
            sc.compaction_count, sc.context_tokens, sc.context_model, st.start_tokens, st.start_model
     FROM scoped sc LEFT JOIN starts st ON st.session_id = sc.id`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'insights-context');
    const num = (col: string): number | null => (rd.opt(col) == null ? null : rd.num(col));
    return {
      id: rd.str('id'),
      title: optStr(rd, 'title'),
      startedAt: optStr(rd, 'started_at'),
      week: optStr(rd, 'week'),
      compactions: rd.num('compaction_count', 0),
      contextTokens: num('context_tokens'),
      contextModel: optStr(rd, 'context_model'),
      startTokens: num('start_tokens'),
      startModel: optStr(rd, 'start_model'),
    };
  });
}

function evidenceOf(list: SessionContext[], detail: (s: SessionContext) => string): InsightEvidence[] {
  return list.slice(0, EVIDENCE_CAP).map((s) => ({
    sessionId: s.id,
    ...(s.startedAt ? { ts: s.startedAt } : {}),
    ...(s.title ? { title: s.title } : {}),
    detail: detail(s),
  }));
}

function weeklySum(ctx: InsightContext, list: SessionContext[], value: (s: SessionContext) => number) {
  const counts = new Map<string, number>();
  for (const s of list) if (s.week) counts.set(s.week, (counts.get(s.week) ?? 0) + value(s));
  return weeklySeries(ctx.weeks, counts);
}

const kTokens = (n: number): string => `${Math.round(n / 1000)}k`;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function compactionFinding(ctx: InsightContext, all: SessionContext[]): InsightFinding | null {
  const compacted = all.filter((s) => s.compactions > 0).sort((a, b) => b.compactions - a.compactions);
  if (compacted.length < MIN_SESSIONS || compacted.length / all.length < COMPACTION_SHARE) return null;
  const share = compacted.length / all.length;
  const total = compacted.reduce((n, s) => n + s.compactions, 0);
  return {
    detector: 'context-pressure',
    severity: share >= 0.3 ? 'high' : share >= 0.15 ? 'medium' : 'low',
    title: `${plural(compacted.length, 'session')} of ${all.length} compacted their context`,
    detail: `${plural(total, 'compaction')} in ${Math.round(share * 100)}% of sessions; each one replaces the conversation with a summary and loses detail.`,
    suggestion:
      'Split long tasks into separate sessions, hand off through a file, delegate exploration to subagents, and trim what loads into every session.',
    occurrences: total,
    sessions: compacted.length,
    weekly: weeklySum(ctx, compacted, (s) => s.compactions),
    evidence: evidenceOf(compacted, (s) => plural(s.compactions, 'compaction')),
    targets: targetsOf(ctx, ['instructions']),
  };
}

function fullFinding(ctx: InsightContext, all: SessionContext[]): InsightFinding | null {
  const full = all
    .flatMap((s) => {
      const window = contextWindowFor(s.contextModel, ctx.pricing);
      return window && s.contextTokens !== null && s.contextTokens >= FULL_SHARE * window
        ? [{ s, share: s.contextTokens / window }]
        : [];
    })
    .sort((a, b) => b.share - a.share);
  if (full.length < MIN_SESSIONS) return null;
  return {
    detector: 'context-pressure',
    severity: severityOf(full.length, 5, 10),
    title: `${plural(full.length, 'session')} ended with the context window over ${FULL_SHARE * 100}% full`,
    detail: `The last prompt of ${plural(full.length, 'session')} used at least ${FULL_SHARE * 100}% of the model's window; responses degrade and compaction is close.`,
    suggestion: 'Start a fresh session sooner, or move exploration into subagents so their reads stay out of the main context.',
    occurrences: full.length,
    sessions: full.length,
    weekly: weeklySum(ctx, full.map((f) => f.s), () => 1),
    evidence: full.slice(0, EVIDENCE_CAP).map(({ s, share }) => ({
      sessionId: s.id,
      ...(s.startedAt ? { ts: s.startedAt } : {}),
      ...(s.title ? { title: s.title } : {}),
      detail: `${kTokens(s.contextTokens!)} tokens, ${Math.round(share * 100)}% of the window`,
    })),
    targets: targetsOf(ctx, ['instructions']),
  };
}

function startFinding(ctx: InsightContext, all: SessionContext[]): InsightFinding | null {
  const starts = all.filter((s) => s.startTokens !== null && s.startModel);
  if (starts.length < MIN_START_SESSIONS) return null;
  const byModel = new Map<string, number>();
  for (const s of starts) byModel.set(s.startModel!, (byModel.get(s.startModel!) ?? 0) + 1);
  const model = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const window = contextWindowFor(model, ctx.pricing);
  if (!window) return null;
  const onModel = starts.filter((s) => s.startModel === model);
  const med = median(onModel.map((s) => s.startTokens!));
  const share = med / window;
  if (share < START_SHARE) return null;
  const sorted = [...onModel].sort((a, b) => b.startTokens! - a.startTokens!);
  return {
    detector: 'context-pressure',
    severity: share >= 0.25 ? 'medium' : 'low',
    title: `Sessions start with ${kTokens(med)} tokens of context (${Math.round(share * 100)}% of ${model}'s window)`,
    detail: `Median size of the first prompt across ${plural(onModel.length, 'session')} on ${model}: the fixed cost of system prompt, instructions, tool and MCP schemas, and skill descriptions.`,
    suggestion: 'Trim the instructions, disable MCP servers and skills that go unused, and move rarely needed detail into files read on demand.',
    occurrences: onModel.length,
    sessions: onModel.length,
    weekly: weeklySum(ctx, onModel, () => 1),
    evidence: evidenceOf(sorted, (s) => `${kTokens(s.startTokens!)} tokens at the first response`),
    targets: targetsOf(ctx, ['instructions', 'mcp', 'skills']),
  };
}

export const contextPressure: Detector = {
  id: 'context-pressure',
  unavailable: (c) =>
    hasCompactionSignal(c.id) || hasPromptSizedUsage(c.id)
      ? null
      : `${c.label} records neither compactions nor per-prompt token usage.`,
  run: async (ctx) => {
    const all = await sessionContexts(ctx);
    if (all.length === 0) return [];
    const found = [
      hasCompactionSignal(ctx.connector.id) ? compactionFinding(ctx, all) : null,
      hasPromptSizedUsage(ctx.connector.id) ? fullFinding(ctx, all) : null,
      hasPromptSizedUsage(ctx.connector.id) ? startFinding(ctx, all) : null,
    ];
    return found.filter((f): f is InsightFinding => f !== null);
  },
};
