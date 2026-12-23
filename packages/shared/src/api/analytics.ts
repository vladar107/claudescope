export interface AnalyticsRow {
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  cacheHitRatio: number;
  messageCount: number;
}

export interface AnalyticsTotals {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  cacheHitRatio: number;
  messageCount: number;
}

export type AnalyticsGroupBy = 'project' | 'model' | 'day' | 'agent';

export interface AnalyticsDateRangeQuery {
  from?: string;
  to?: string;
  timeZone?: string;
  machine?: string;
}

export interface AnalyticsScopeQuery extends AnalyticsDateRangeQuery {
  project?: string;
}

export interface AnalyticsQuery extends AnalyticsScopeQuery {
  groupBy: AnalyticsGroupBy;
}

export interface ActivityQuery extends AnalyticsDateRangeQuery {
  today?: string;
  tzOffsetMinutes?: number;
}

export type DigestQuery = AnalyticsDateRangeQuery;

export type SessionEfficiencySort =
  | 'title'
  | 'cost'
  | 'tokens'
  | 'responses'
  | 'duration'
  | 'cacheHitRatio'
  | 'costPerResponse'
  | 'tokensPerResponse'
  | 'toolCallCount'
  | 'toolCallsPerResponse'
  | 'contextTokens'
  | 'compactionCount';

export type SortDir = 'asc' | 'desc';

export interface SessionEfficiencyQuery extends AnalyticsScopeQuery {
  sort?: SessionEfficiencySort;
  dir?: SortDir;
  limit?: number;
  minResponses?: number;
}

export interface SessionEfficiencyRow {
  sessionId: string;
  title: string;
  titleDerived: boolean;
  projectId: string;
  projectDisplayName: string;
  connectorId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  responses: number;
  totalTokens: number;
  costUsd: number;
  toolCallCount: number;
  cacheHitRatio: number;
  costPerResponse: number;
  tokensPerResponse: number;
  toolCallsPerResponse: number;
  contextTokens: number | null;
  contextWindow: number | null;
  compactionCount: number | null;
}

export interface SessionEfficiencyStat {
  median: number;
  q1: number;
  q3: number;
}

export interface SessionEfficiencyResponse {
  rows: SessionEfficiencyRow[];
  summary: {
    sessionCount: number;
    totalCostUsd: number;
    top3CostUsd: number;
    columns: {
      responses: SessionEfficiencyStat;
      costUsd: SessionEfficiencyStat;
      costPerResponse: SessionEfficiencyStat;
      toolCallCount: SessionEfficiencyStat;
      toolCallsPerResponse: SessionEfficiencyStat;
      cacheHitRatio: SessionEfficiencyStat;
      contextTokens: SessionEfficiencyStat;
      compactionCount: SessionEfficiencyStat;
    };
  };
}

export interface AnalyticsResponse {
  rows: AnalyticsRow[];
  totals: AnalyticsTotals;
}

export type ImpactGroupBy = 'agent' | 'day' | 'file';

export interface ImpactQuery extends AnalyticsScopeQuery {
  groupBy?: ImpactGroupBy;
}

export interface ImpactRow {
  key: string;
  additions: number;
  deletions: number;
  edits: number;
  filesTouched: number;
  sessions: number;
}

export interface ImpactTotals {
  additions: number;
  deletions: number;
  edits: number;
  filesTouched: number;
  sessions: number;
}

export interface ImpactResponse {
  rows: ImpactRow[];
  totals: ImpactTotals;
}

export interface ActivityCell {
  dow: number;
  hour: number;
  count: number;
}

export interface StreakInfo {
  current: number;
  longest: number;
  lastActiveDay: string | null;
}

export interface ActivityResponse {
  heatmap: ActivityCell[];
  streak: StreakInfo;
}

export type ToolUsageKind = 'tool' | 'skill';

export interface ToolUsageQuery extends AnalyticsScopeQuery {
  kind?: ToolUsageKind;
}

export interface ToolUsageRow {
  tool: string;
  agent: string;
  count: number;
}

export interface ToolUsageResponse {
  rows: ToolUsageRow[];
}

export interface ErrorAnalyticsRow {
  connectorId: string;
  sessions: number;
  toolCalls: number;
  toolErrors: number | null;
  errorRate: number | null;
  interrupts: number | null;
  interruptsPerSession: number | null;
  availabilityNote?: string;
}

export interface ErrorAnalyticsResponse {
  rows: ErrorAnalyticsRow[];
}

export interface DigestTotals {
  sessions: number;
  activeProjects: number;
  responses: number;
  totalTokens: number;
  costUsd: number;
}

export interface DigestProjectRow {
  projectId: string;
  cwd: string;
  sessions: number;
  totalTokens: number;
  costUsd: number;
}

export interface DigestCountRow {
  key: string;
  count: number;
}

export interface DigestBiggestSession {
  id: string;
  title: string;
  connectorId: string;
  costUsd: number;
  totalTokens: number;
}

export interface DigestImpact {
  additions: number;
  deletions: number;
  edits: number;
  filesTouched: number;
  topFiles: { path: string; additions: number; deletions: number }[];
}

export interface DigestErrors {
  toolCalls: number;
  toolErrors: number;
  errorRate: number | null;
  unknownAgents: string[];
}

export interface DigestResponse {
  from: string;
  to: string;
  totals: DigestTotals;
  topProjects: DigestProjectRow[];
  models: DigestCountRow[];
  topTools: DigestCountRow[];
  agents: DigestCountRow[];
  biggestSession: DigestBiggestSession | null;
  streak: StreakInfo;
  impact: DigestImpact;
  errors: DigestErrors | null;
  interrupts: number | null;
}

export type AgentUsageGranularity = 'per-response' | 'session-level' | 'none';

export interface AgentComparisonRow {
  connectorId: string;
  usageGranularity: AgentUsageGranularity;
  availabilityNote?: string;
  sessions: number;
  responses: number;
  toolCalls: number;
  toolCallsPerResponse: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costPerSession: number | null;
  costPerResponse: number | null;
  tokensPerResponse: number | null;
  cacheHitRatio: number | null;
  subagentSessions: number;
  subagentShare: number | null;
  toolErrors: number | null;
  errorRate: number | null;
  interrupts: number | null;
}

export interface PrLinkedStats {
  sessions: number;
  costUsd: number;
  costPerPrSession: number | null;
}

export interface AgentComparisonResponse {
  rows: AgentComparisonRow[];
  prLinked: PrLinkedStats;
}
