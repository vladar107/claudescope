import type { AnalyticsGroupBy, AnalyticsResponse, AnalyticsTotals, ProjectMeta, StreakInfo } from '@claudescope/shared';
import type { ApiState } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components/index.js';
import { BreakdownChart, type BreakdownMetric, type BreakdownSort } from './BreakdownChart.js';
import { ChartCard, SegmentedControl, StatCard, TokenMiniBar } from './cards.js';
import { formatCost, formatCount, formatPct } from './format.js';
import { TimeSeriesChart } from './TimeSeriesChart.js';

const METRIC_OPTIONS: { value: BreakdownMetric; label: string }[] = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'cost', label: 'Cost' },
];
const SORT_OPTIONS: { value: BreakdownSort; label: string }[] = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'cost', label: 'Cost' },
];

export function OverviewView({
  breakdown,
  series,
  streak,
  groupBy,
  metric,
  onMetric,
  sortBy,
  onSortBy,
  showCache,
  projectsById,
}: {
  breakdown: ApiState<AnalyticsResponse>;
  series: ApiState<AnalyticsResponse>;
  streak: StreakInfo | null;
  groupBy: AnalyticsGroupBy;
  metric: BreakdownMetric;
  onMetric: (metric: BreakdownMetric) => void;
  sortBy: BreakdownSort;
  onSortBy: (sort: BreakdownSort) => void;
  showCache: boolean;
  projectsById: Map<string, ProjectMeta>;
}) {
  const totals = breakdown.data?.totals ?? series.data?.totals ?? null;
  const error = breakdown.error ?? series.error;
  const totalsLoading = (breakdown.loading || series.loading) && !totals;

  return error ? (
    <ErrorBox
      error={error}
      title="Failed to load analytics"
      onRetry={() => {
        breakdown.reload();
        series.reload();
      }}
    />
  ) : (
    <>
      <SummaryCards
        totals={totals}
        loading={totalsLoading}
        showCache={showCache}
        streak={streak}
      />

      <div className="tv-analytics__charts">
        <ChartCard
          title="Tokens & cost over time"
          hint="grouped by day"
          loading={series.loading}
          empty={!series.data || series.data.rows.length === 0}
        >
          {series.data && <TimeSeriesChart rows={series.data.rows} showCache={showCache} />}
        </ChartCard>

        <ChartCard
          title={`Breakdown ${groupByNoun(groupBy)}`}
          hint={`top 15 by ${sortBy === 'cost' ? 'cost' : 'tokens'}`}
          loading={breakdown.loading}
          empty={!breakdown.data || breakdown.data.rows.length === 0}
          actions={
            <>
              <SegmentedControl
                label="Metric"
                options={METRIC_OPTIONS}
                value={metric}
                onChange={onMetric}
              />
              <SegmentedControl
                label="Sort by"
                options={SORT_OPTIONS}
                value={sortBy}
                onChange={onSortBy}
              />
            </>
          }
        >
          {breakdown.data && (
            <BreakdownChart
              rows={breakdown.data.rows}
              groupBy={groupBy}
              showCache={showCache}
              metric={metric}
              sortBy={sortBy}
              projectsById={projectsById}
            />
          )}
        </ChartCard>
      </div>
    </>
  );
}

function groupByNoun(g: AnalyticsGroupBy): string {
  return g === 'project'
    ? 'by project'
    : g === 'agent'
      ? 'by agent'
      : g === 'model'
        ? 'by model'
        : 'by day';
}

function SummaryCards({
  totals,
  loading,
  showCache,
  streak,
}: {
  totals: AnalyticsTotals | null;
  loading: boolean;
  showCache: boolean;
  streak: StreakInfo | null;
}) {
  if (loading) {
    return (
      <div className="tv-card" style={{ marginBottom: 'var(--tv-space-5)' }}>
        <Spinner label="Loading totals…" />
      </div>
    );
  }
  if (!totals) return null;

  const cacheTokens = totals.cacheReadTokens + totals.cacheCreationTokens;
  const totalTokens = showCache ? totals.totalTokens : totals.inputTokens + totals.outputTokens;
  const cacheReadShare = totals.totalTokens > 0 ? totals.cacheReadTokens / totals.totalTokens : 0;

  return (
    <div className="tv-analytics__cards">
      <StatCard
        label="Total tokens"
        value={formatCount(totalTokens)}
        sub={
          <span className="tv-stat-card__tokens">
            <TokenMiniBar
              input={totals.inputTokens}
              output={totals.outputTokens}
              cache={showCache ? cacheTokens : 0}
            />
            <span>
              {formatCount(totals.inputTokens)} in · {formatCount(totals.outputTokens)} out
              {showCache && <> · {formatCount(cacheTokens)} cache</>}
            </span>
          </span>
        }
      />
      <StatCard
        label="Total cost"
        value={formatCost(totals.costUsd)}
        sub={`list-price estimate · ${formatPct(cacheReadShare)} of tokens cache-read`}
      />
      <StatCard
        label="Assistant messages"
        value={formatCount(totals.messageCount)}
        sub="usage-bearing events"
      />
      {streak && (
        <StatCard
          label="Prompt streak"
          value={`🔥 ${streak.current} ${streak.current === 1 ? 'day' : 'days'}`}
          sub={`longest ${streak.longest}`}
        />
      )}
      {showCache && (
        <StatCard
          label="Input from cache"
          value={formatPct(totals.cacheHitRatio)}
          sub={`${formatCount(totals.cacheReadTokens)} read · ${formatCount(totals.cacheCreationTokens)} written`}
        />
      )}
    </div>
  );
}
