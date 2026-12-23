import { Link } from 'react-router';
import { type AgentUsageGranularity, type LiveRun, type LiveSession } from '@claudescope/shared';
import { AgentBadge, formatCost } from '../../components';
import { contextPct } from '../browse/format.js';
import { ago, elapsed, runName, STALLABLE, stateLabel, toolSummary } from './liveFormat.js';
import { burnRate, formatRate, MINUTE_MS, SPARK_MINUTES, sparkPoints } from './liveTrends.js';

const MAX_RUN_LINES = 5;
const WARN_CONTEXT_RATIO = 0.8;

export function costLabel(
  granularity: AgentUsageGranularity,
  ended: boolean,
  costUsd: number | undefined,
): string {
  if (granularity === 'none') return 'not recorded';
  if (granularity === 'session-level' && !ended) return 'at session end';
  return formatCost(costUsd ?? 0);
}

function Sparkline({ live, now }: { live: LiveSession; now: number }) {
  const points = sparkPoints(live, now);
  const total = points.reduce((a, b) => a + b, 0);
  const max = Math.max(1, ...points);
  const step = 120 / (SPARK_MINUTES - 1);
  const d = points.map((v, i) => `${(i * step).toFixed(1)},${(22 - (v / max) * 20).toFixed(1)}`);
  return (
    <svg
      className="tv-live__spark"
      width="120"
      height="24"
      viewBox="0 0 120 24"
      role="img"
      aria-label={`Activity: ${total} events in the last ${SPARK_MINUTES} minutes`}
    >
      <polyline points={d.join(' ')} fill="none" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

interface RunLine {
  run: LiveRun;
  depth: number;
}

function runLines(runs: LiveRun[]): RunLine[] {
  const active = runs.filter((r) => r.active);
  const ids = new Set(active.map((r) => r.agentId));
  const out: RunLine[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const run of active) {
      const isRoot = parent === undefined && (!run.parentAgentId || !ids.has(run.parentAgentId));
      if (isRoot || (parent !== undefined && run.parentAgentId === parent)) {
        out.push({ run, depth });
        walk(run.agentId, depth + 1);
      }
    }
  };
  walk(undefined, 0);
  return out;
}

export function LiveCard({ live, now, stallMs }: { live: LiveSession; now: number; stallMs: number }) {
  const { meta } = live;
  const idleMs = now - live.lastWriteMs;
  const stuck = STALLABLE.includes(live.state) && idleMs > stallMs;
  const label = stateLabel(live.state, live.openTool);
  const lines = runLines(live.runs);
  const doneRuns = live.runs.filter((r) => !r.active).length;
  const shown = lines.slice(0, MAX_RUN_LINES);
  const { contextTokens, contextWindow } = meta;
  const ratio =
    contextTokens != null && contextWindow ? Math.min(1, contextTokens / contextWindow) : undefined;
  const pct = contextPct(contextTokens, contextWindow);

  const rate = burnRate(live, now);
  let rateText = '';
  if (live.state !== 'idle' && rate !== undefined) rateText = formatRate(rate);
  else if (live.state !== 'idle' && live.usageGranularity === 'session-level') rateText = 'cost lands at session end';

  const ticks = (live.compactions ?? [])
    .map((c) => c.preTokens)
    .filter((t): t is number => t != null && !!contextWindow && t > 0);

  let since = '';
  if (live.state === 'tool' && live.openTool?.sinceMs != null) {
    since = `for ${elapsed(live.openTool.sinceMs, now)}`;
  } else if ((live.state === 'idle' || live.state === 'working') && live.stateSinceMs != null) {
    since = `since ${elapsed(live.stateSinceMs, now)} ago`;
  }

  return (
    <article
      className={`tv-live__card tv-live__card--${stuck ? 'stuck' : live.state}${live.state === 'idle' ? ' tv-live__card--idle' : ''}`}
    >
      <div className="tv-live__card-top">
        <AgentBadge connectorId={meta.connectorId} />
        <span className="tv-mono tv-muted tv-live__project">
          {meta.projectDisplayName}
          {meta.gitBranch ? ` · ${meta.gitBranch}` : ''}
        </span>
        <span className="tv-muted tv-live__nowrap tv-live__last-write">
          last write {ago(live.lastWriteMs, now)}
        </span>
      </div>

      <Link to={`/sessions/${encodeURIComponent(meta.id)}`} className="tv-live__title">
        {meta.title || 'Untitled session'}
      </Link>

      <div className="tv-live__trend">
        <Sparkline live={live} now={now} />
        {rateText ? <span className="tv-muted tv-live__rate">{rateText}</span> : null}
      </div>

      <div className="tv-live__state-row">
        {stuck ? (
          <span className="tv-live__pill tv-live__pill--stuck">
            <span className="tv-live__dot" aria-hidden="true" />
            Possibly stuck
          </span>
        ) : (
          <span className={`tv-live__pill tv-live__pill--${live.state}`}>
            <span className="tv-live__dot" aria-hidden="true" />
            {label}
          </span>
        )}
        <span className="tv-muted tv-live__since">
          {stuck ? `${label} · no writes for ${Math.floor(idleMs / MINUTE_MS)} min` : since}
        </span>
      </div>

      {live.state === 'tool' && live.openTool ? (
        <div className="tv-mono tv-live__tool">{toolSummary(live.openTool)}</div>
      ) : null}
      {live.state === 'idle' && live.lastText ? (
        <p className="tv-muted tv-live__quote">{live.lastText}</p>
      ) : null}

      {shown.length > 0 || doneRuns > 0 ? (
        <div className="tv-live__runs">
          {shown.length > 0 ? (
            <ul className="tv-live__run-list">
              {shown.map(({ run, depth }) => (
                <li
                  key={run.agentId}
                  className="tv-live__run"
                  style={{ paddingLeft: `${depth * 16}px` }}
                >
                  <span className="tv-muted" aria-hidden="true">
                    {depth > 0 ? '└' : '├'}
                  </span>
                  <span className="tv-live__run-name">{runName(run)}</span>
                  <span className="tv-mono tv-muted tv-live__run-what">
                    {run.openTool ? toolSummary(run.openTool) : stateLabel(run.state, run.openTool)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {lines.length > shown.length ? (
            <p className="tv-muted tv-live__run-more">+ {lines.length - shown.length} more</p>
          ) : null}
          {doneRuns > 0 ? <p className="tv-muted tv-live__run-more">+ {doneRuns} done</p> : null}
        </div>
      ) : null}

      <footer className="tv-live__card-foot tv-muted">
        {ratio !== undefined ? (
          <span className="tv-live__ctx">
            <span className="tv-live__bar" aria-hidden="true">
              {ticks.map((t, i) => (
                <span
                  key={i}
                  className="tv-live__tick"
                  style={{ left: `${Math.min(100, (t / (contextWindow ?? 1)) * 100)}%` }}
                />
              ))}
              <span
                className={`tv-live__bar-fill${ratio >= WARN_CONTEXT_RATIO ? ' tv-live__bar-fill--warn' : ''}`}
                style={{ width: `${Math.round(ratio * 100)}%` }}
              />
            </span>
            {pct} context
          </span>
        ) : contextTokens == null ? (
          <span>context not recorded</span>
        ) : null}
        {meta.compactionCount !== undefined ? (
          <span>
            {meta.compactionCount} compaction{meta.compactionCount === 1 ? '' : 's'}
          </span>
        ) : null}
        <span>
          {meta.toolCallCount} tool{meta.toolCallCount === 1 ? '' : 's'}
          {live.toolErrors ? ` · ${live.toolErrors} failed` : ''}
        </span>
        <span className="tv-live__cost">
          {costLabel(live.usageGranularity, live.state === 'ended', meta.totalCostUsd)}
        </span>
      </footer>
      {live.runs.length > 0 ? (
        <Link to={`/live/${encodeURIComponent(meta.id)}`} className="tv-live__focus-link">
          Agents &amp; messages
        </Link>
      ) : null}
    </article>
  );
}
