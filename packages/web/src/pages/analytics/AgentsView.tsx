import type { AgentComparisonResponse, ToolUsageResponse } from '@claudescope/shared';
import type { ApiState } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components/index.js';
import { AgentComparisonTable } from './AgentComparisonTable.js';
import { ChartCard, StatCard } from './cards.js';
import { formatCost, formatCount } from './format.js';
import { SkillUsageChart } from './SkillUsageChart.js';
import { ToolUsageChart } from './ToolUsageChart.js';

export function AgentsView({
  agents,
  tools,
  skills,
  showCache,
}: {
  agents: ApiState<AgentComparisonResponse>;
  tools: ApiState<ToolUsageResponse>;
  skills: ApiState<ToolUsageResponse>;
  showCache: boolean;
}) {
  return agents.error ? (
    <ErrorBox
      error={agents.error}
      title="Failed to load agent comparison"
      onRetry={agents.reload}
    />
  ) : agents.loading && !agents.data ? (
    <div className="tv-card">
      <Spinner label="Loading…" />
    </div>
  ) : !agents.data || agents.data.rows.length === 0 ? (
    <div className="tv-card tv-chart-empty">No sessions in range.</div>
  ) : (
    <>
      <div className="tv-analytics__cards">
        <StatCard
          label="PR-linked sessions"
          value={formatCount(agents.data.prLinked.sessions)}
          sub={
            agents.data.prLinked.costPerPrSession !== null
              ? `${formatCost(agents.data.prLinked.costUsd)} total · ${formatCost(agents.data.prLinked.costPerPrSession)} per PR session · PR links recorded by Claude Code only`
              : 'PR links are recorded by Claude Code only'
          }
        />
      </div>
      <AgentComparisonTable rows={agents.data.rows} showCache={showCache} />
      <div className="tv-analytics__charts">
        <ChartCard
          title="Tool usage"
          hint="calls by category"
          loading={tools.loading}
          empty={!tools.data || tools.data.rows.length === 0}
        >
          {tools.data && <ToolUsageChart rows={tools.data.rows} />}
        </ChartCard>
        <ChartCard
          title="Skill usage"
          hint="calls by skill"
          loading={skills.loading}
          empty={!skills.data || skills.data.rows.length === 0}
        >
          {skills.data && <SkillUsageChart rows={skills.data.rows} />}
        </ChartCard>
      </div>
    </>
  );
}
