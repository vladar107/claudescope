import type { ModelId } from './events.js';
import type { SubagentRun, ThreadItem } from './thread.js';

export interface AgentBreakdown {
  connectorId: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
}

export interface SurfaceBreakdown {
  surface: string;
  sessionCount: number;
}

export interface MachineBreakdown {
  machineId: string;
  machineName?: string;
  sessionCount: number;
}

export interface ProjectMeta {
  id: string;
  cwd: string;
  displayName: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
  lastActive: string;
  connectorIds: string[];
  agents: AgentBreakdown[];
  surfaces: SurfaceBreakdown[];
  machines: MachineBreakdown[];
  sources?: ProjectSource[];
}

export type ProjectLinkKind = 'manual' | 'home-path';

export interface ProjectSource {
  machineId: string;
  machineName: string;
  isLocal: boolean;
  cwd: string;
  link?: ProjectLinkKind;
  rule?: 'link' | 'separate';
}

export interface ProjectLinkRequest {
  machineId: string;
  remoteCwd: string;
  localCwd: string | null;
}

export interface ProjectLinkResponse {
  projectId: string;
}

export interface SessionMeta {
  id: string;
  projectId: string;
  projectDisplayName: string;
  title: string;
  titleDerived?: boolean;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
  totalCostUsd: number;
  models: ModelId[];
  providers: string[];
  hasLocalProvider?: boolean;
  gitBranch?: string;
  prUrl?: string;
  sizeBytes: number;
  hasSidechain: boolean;
  connectorId: string;
  contextTokens?: number;
  contextWindow?: number;
  compactionCount?: number;
  surface?: string;
  machineId?: string;
  machineName?: string;
}

export interface MachineInfo {
  id: string;
  name: string;
  isLocal: boolean;
}

export type MachinesResponse = MachineInfo[];

export interface SearchResult {
  sessionId: string;
  projectId: string;
  title: string;
  snippet: string;
  score: number;
  messageUuid: string;
  role: string;
  connectorId?: string;
  endedAt?: string;
  totalCostUsd?: number;
  machineId?: string;
  machineName?: string;
}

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

export type SessionSort = 'recent' | 'oldest' | 'tokens' | 'cost' | 'messages' | 'context';

export interface SessionsQuery {
  project?: string;
  sort?: SessionSort;
  q?: string;
  agent?: string;
  branch?: string;
  surface?: string;
  machine?: string;
  limit?: number;
  offset?: number;
}

export const SESSIONS_TOTAL_HEADER = 'x-total-count';

export interface SessionDetailQuery {
  offset?: number;
  limit?: number;
  around?: string;
  radius?: number;
  tail?: number;
  maxToolChars?: number;
}

export type SearchType = 'user' | 'assistant' | 'all';

export type SearchScope = 'sessions' | 'all' | 'memory';

export type SnippetFormat = 'html' | 'plain';

export interface SearchQuery {
  q: string;
  project?: string;
  type?: SearchType;
  scope?: SearchScope;
  format?: SnippetFormat;
  literal?: boolean;
  machine?: string;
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

export type ProjectsResponse = ProjectMeta[];

export type SessionsResponse = SessionMeta[];

export interface ResumeInfo {
  cwd: string;
  resumeCommand: string;
  forkCommand?: string;
}

export interface SessionWindow {
  offset: number;
  limit: number;
  total: number;
  anchorFound?: boolean;
}

export interface SessionDetailResponse {
  meta: SessionMeta;
  thread: ThreadItem[];
  subagents: SubagentRun[];
  resume?: ResumeInfo;
  window?: SessionWindow;
}

export interface SessionFingerprintResponse {
  fingerprint: string;
  lastModifiedMs: number;
}

export interface MemorySearchHit {
  connectorId: string;
  label: string;
  scope: 'global' | 'project';
  projectId?: string;
  projectDisplayName?: string;
  title: string;
  category?: string;
  snippet: string;
  sourcePath: string;
  originSessionId?: string;
}

export interface SearchResponse {
  sessions: SearchResult[];
  memory: MemorySearchHit[];
}

export interface SourceInfo {
  id: string;
  label: string;
  path: string;
}

export type SourcesResponse = SourceInfo[];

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

export interface ReindexResponse {
  reindexed: number;
  failed: number;
  durationMs: number;
}

export interface IndexingProgress {
  processed: number;
  total: number;
}

export interface HealthResponse {
  status: 'ok';
  version: string;
  ready: boolean;
  dataVersion: number;
  indexing?: IndexingProgress;
  updateAvailable?: string;
  indexer?: Pick<IndexerStatus, 'state' | 'paused' | 'intervalMs'>;
}

export type SettingSource = 'env' | 'file' | 'default';

export type SettingValue = string | number | boolean;

export interface EditableSetting {
  key: string;
  label: string;
  group: 'sources' | 'indexing' | 'startup' | 'sync' | 'security';
  type: 'path' | 'number' | 'boolean' | 'string';
  envVar?: string;
  effective: SettingValue;
  source: SettingSource;
  fileValue?: SettingValue;
  defaultValue: SettingValue;
  live: boolean;
  exists?: boolean;
  connectorId?: string;
}

export interface ReadOnlySetting {
  key: string;
  label: string;
  envVar?: string;
  value: string | number;
  source: SettingSource;
}

export interface SettingsResponse {
  schemaVersion: number;
  editable: EditableSetting[];
  readOnly: ReadOnlySetting[];
}

export interface SettingsUpdateRequest {
  set: Record<string, SettingValue | null>;
}

export interface SettingsUpdateResponse {
  settings: SettingsResponse;
  applied: { key: string; live: boolean }[];
  warnings: { key: string; message: string }[];
}

export interface IndexerStatus {
  state: 'building' | 'watching' | 'paused' | 'indexing';
  paused: boolean;
  intervalMs: number;
  lastPassAt: string | null;
  lastPass: ReindexResponse | null;
  rebuilding: boolean;
}

export interface RebuildStartedResponse {
  started: true;
}

export interface PricingRefreshResponse {
  fetchedAt: string;
  modelCount: number;
  changed: number;
  path: string;
}

export interface SystemInfoResponse {
  version: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  installMethod: 'npm' | 'brew' | 'nix';
  updateCommand: string;
  startedAt: string;
  dataVersion: number;
}

export type SyncErrorCode =
  | 'cloned-state-dir'
  | 'manifest-missing'
  | 'manifest-unreadable'
  | 'manifest-too-large'
  | 'previous-shared-file'
  | 'clock-skew'
  | 's3'
  | 'network'
  | 'not-configured'
  | 'passphrase-needed'
  | 'unknown';

export interface SyncError {
  code: SyncErrorCode;
  message: string;
  at: string;
  s3Code?: string;
  httpStatus?: number;
}

export interface SyncPushStatus {
  at: string;
  outcome: 'pushed' | 'unchanged' | 'skipped' | 'failed';
  filesUploaded: number;
  segmentsUploaded: number;
  bytesUploaded: number;
  skippedFiles: number;
}

export interface SyncPullMachine {
  machineId: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'absent';
  reason?: string;
}

export interface SyncPullStatus {
  at: string;
  outcome: 'done' | 'failed';
  machines: SyncPullMachine[];
  bytesDownloaded: number;
  filesWritten: number;
  filesPruned: number;
}

export interface SyncStatus {
  running: { push: boolean; pull: boolean; purge: boolean };
  lastPush?: SyncPushStatus;
  lastPull?: SyncPullStatus;
  lastPushError?: SyncError;
  lastPullError?: SyncError;
  bucketBytes: number;
}

export type SyncMissing = 'endpoint' | 'bucket' | 'accessKeyId' | 'secretAccessKey' | 'passphrase';

export interface SyncResponse {
  machineId: string;
  target: { endpoint: string; region: string; bucket: string; accessKeyId: string } | null;
  secretSet: boolean;
  keysSet: boolean;
  missing: SyncMissing[];
  download: boolean;
  pushIntervalMs: number;
  pullIntervalMs: number;
  projects: string[];
  forgotten: { id: string; name?: string }[];
  status: SyncStatus;
}

export interface SyncCredentialsRequest {
  secretAccessKey: string | null;
}

export interface SyncPassphraseRequest {
  passphrase: string;
  create?: boolean;
}

export interface SyncProjectsRequest {
  projects: string[];
}

export interface SyncRunStartedResponse {
  started: true;
}

export interface SyncPurgeResponse extends SyncResponse {
  purged: { objectsDeleted: number; bytesDeleted: number };
}

export type SyncApiErrorCode =
  | 'invalid-body'
  | 'not-configured'
  | 'download-off'
  | 'invalid-secret'
  | 'invalid-passphrase'
  | 'not-initialized'
  | 'wrong-passphrase'
  | 'kdf-mismatch'
  | 'busy'
  | 'bucket-invalid'
  | 'bucket-too-new'
  | 's3'
  | 'local-io'
  | 'invalid-projects'
  | 'invalid-id'
  | 'local-machine'
  | 'download-on'
  | 'download-forced-by-env'
  | 'mirror-busy'
  | 'purge-incomplete'
  | 'purge-failed'
  | 'purge-running';

export interface SyncApiError {
  error: SyncApiErrorCode;
  missing?: SyncMissing[];
  syncError?: SyncError;
}

export type MemoryProvenance = 'user-authored' | 'agent-authored';

export type MemoryKind = 'fact' | 'document';

export interface MemorySource {
  provenance: MemoryProvenance;
  kind: MemoryKind;
  title: string;
  description?: string;
  category?: string;
  markdown: string;
  sourcePath: string;
  updatedAt: string;
  originSessionId?: string;
  relatedNames?: string[];
  empty?: boolean;
}

export interface GlobalMemory {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}

export interface ProjectAgentMemory {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}

export interface ProjectMemory {
  projectId: string;
  displayName?: string;
  byAgent: ProjectAgentMemory[];
}

export interface ProjectMemorySummary {
  projectId: string;
  displayName: string;
  counts: { connectorId: string; count: number }[];
}

export interface MemoryPreview {
  title: string;
  category?: string;
  description?: string;
  provenance: MemoryProvenance;
  kind: MemoryKind;
  scope: 'global' | 'project';
}

export interface MemoryConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  globalFiles: number;
  projectsWithFacts: number;
  totalFacts: number;
  preview?: MemoryPreview;
}

export interface MemoryResponse {
  global: GlobalMemory[];
  projects: ProjectMemorySummary[];
  connectors: MemoryConnectorOverview[];
}

export type ProjectMemoryResponse = ProjectMemory;

export type SkillOrigin = 'user' | 'plugin' | 'shared' | 'system' | 'project';

export interface ProjectRef {
  id: string;
  cwd: string;
  displayName: string;
}

export interface SkillPlugin {
  name: string;
  marketplace?: string;
  version?: string;
  /** The marketplace's GitHub repository (`owner/repo`), when the agent records one. */
  repo?: string;
}

export interface SkillUsage {
  calls: number;
  sessions: number;
  lastUsedAt?: string;
}

export interface InstalledSkill {
  name: string;
  description?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  sourcePath: string;
  realPath?: string;
  updatedAt: string;
  visibleTo: string[];
  usage?: SkillUsage;
  /** Absent while security checks are off. */
  check?: ExtensionCheck;
}

export interface UnlocatedSkill {
  name: string;
  usage: SkillUsage;
}

export interface AgentSkills {
  connectorId: string;
  label: string;
  usageSignal: boolean;
  usageNote?: string;
  skills: InstalledSkill[];
  projects: ProjectSkills[];
  unlocated: UnlocatedSkill[];
}

export interface ProjectSkills {
  project: ProjectRef;
  skills: InstalledSkill[];
}

export interface SkillsConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
  preview?: { name: string; description?: string };
}

export interface SkillsResponse {
  connectors: SkillsConnectorOverview[];
  agents: AgentSkills[];
  securityChecks: boolean;
}

export interface InstalledSubagent {
  name: string;
  description?: string;
  model?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  sourcePath: string;
  realPath?: string;
  updatedAt: string;
  visibleTo: string[];
  usage?: SkillUsage;
}

export interface UnlocatedSubagent {
  name: string;
  usage: SkillUsage;
}

export interface AgentSubagents {
  connectorId: string;
  label: string;
  usageSignal: boolean;
  usageNote?: string;
  subagents: InstalledSubagent[];
  projects: ProjectSubagents[];
  unlocated: UnlocatedSubagent[];
}

export interface ProjectSubagents {
  project: ProjectRef;
  subagents: InstalledSubagent[];
}

export interface SubagentsConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
}

export interface SubagentsResponse {
  connectors: SubagentsConnectorOverview[];
  agents: AgentSubagents[];
}

export type ExtensionScope = 'user' | 'project' | 'plugin';

export type McpTransport = 'stdio' | 'http' | 'sse' | 'unknown';

export type PackageEcosystem = 'npm' | 'PyPI';

export interface CheckedPackage {
  ecosystem: PackageEcosystem;
  name: string;
  version?: string;
}

export interface CheckAdvisory {
  id: string;
  url: string;
  summary?: string;
}

export type ExtensionCheckState = 'flagged' | 'clear' | 'pending' | 'uncheckable';

export type UncheckableReason =
  | 'remote'
  | 'no-registry'
  | 'custom-registry'
  | 'unrecognized'
  | 'no-source'
  | 'unsupported-source'
  | 'private-source'
  | 'no-audit';

export type SkillAuditStatus = 'pass' | 'warn' | 'fail';

export interface SkillAudit {
  provider: string;
  status: SkillAuditStatus;
  riskLevel?: string;
  summary?: string;
  auditedAt?: string;
}

export interface CheckedSkill {
  source: string;
  slug: string;
}

/** A verdict from an outside source. `clear` means nobody has flagged it, never that it is safe. */
export interface ExtensionCheck {
  state: ExtensionCheckState;
  source?: 'osv' | 'skills.sh';
  package?: CheckedPackage;
  skill?: CheckedSkill;
  /** Every provider's verdict on the skill; `severity` is the worst of them when flagged. */
  audits?: SkillAudit[];
  severity?: 'fail' | 'warn';
  url?: string;
  advisories?: CheckAdvisory[];
  /** `version`: the pinned release is flagged. `package`: some release is, which one runs here is unknown or another. */
  match?: 'version' | 'package';
  checkedAt?: string;
  reason?: UncheckableReason;
}

export interface InstalledMcpServer {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
  enabled?: boolean;
  scope: ExtensionScope;
  project?: string;
  projectRef?: ProjectRef;
  plugin?: SkillPlugin;
  sourcePath: string;
  /** Absent while security checks are off. */
  check?: ExtensionCheck;
}

export interface InstalledHook {
  event: string;
  matcher?: string;
  type: string;
  command?: string;
  url?: string;
  timeoutSec?: number;
  enabled?: boolean;
  scope: ExtensionScope;
  projectRef?: ProjectRef;
  /** From a machine-local settings file (`*.local.json`), which the agent keeps out of git. */
  uncommitted?: boolean;
  plugin?: SkillPlugin;
  sourcePath: string;
}

export type PluginKind = 'bundle' | 'package' | 'file';

export interface PluginContents {
  skills: number;
  mcpServers: number;
  hooks: number;
}

export interface InstalledPlugin {
  name: string;
  marketplace?: string;
  version?: string;
  description?: string;
  kind: PluginKind;
  /** On a project row, what the repository's config sets; absent when it only holds the plugin. */
  enabled?: boolean;
  /** False when a repository names a plugin with no installed copy that loads there. */
  installed?: boolean;
  contents?: PluginContents;
  /** `project` on a home row when every install was made for a single project. */
  scope?: 'project';
  projectRef?: ProjectRef;
  /** From a machine-local settings file (`*.local.json`), which the agent keeps out of git. */
  uncommitted?: boolean;
  sourcePath: string;
}

export interface AgentExtensions {
  connectorId: string;
  label: string;
  mcpServers: InstalledMcpServer[] | null;
  hooks: InstalledHook[] | null;
  plugins: InstalledPlugin[] | null;
}

export interface ExtensionsResponse {
  agents: AgentExtensions[];
  securityChecks: boolean;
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

export const INSIGHT_DETECTORS = [
  'repeated-tool-error',
  'denied-calls',
  'interrupts',
  'context-pressure',
  'model-fit',
  'unused-skill',
  'unused-subagent',
  'unused-mcp',
] as const;

export type InsightDetectorId = (typeof INSIGHT_DETECTORS)[number];

export type InsightSeverity = 'high' | 'medium' | 'low';

export type HarnessConfigKind = 'instructions' | 'settings' | 'hooks' | 'skills' | 'subagents' | 'mcp';

export interface HarnessConfigTarget {
  kind: HarnessConfigKind;
  scope: 'global' | 'project';
  path: string;
  note?: string;
}

export interface InsightEvidence {
  sessionId: string;
  uuid?: string;
  ts?: string;
  title?: string;
  detail?: string;
}

export interface InsightWeek {
  week: string;
  count: number;
}

export interface InsightFinding {
  detector: InsightDetectorId;
  severity: InsightSeverity;
  title: string;
  detail: string;
  suggestion: string;
  occurrences: number;
  sessions: number;
  weekly: InsightWeek[];
  estimatedSavings?: { tokens?: number; costUsd?: number; basis: string };
  evidence: InsightEvidence[];
  subjects?: string[];
  targets: HarnessConfigTarget[];
}

export interface InsightDetectorStatus {
  detector: InsightDetectorId;
  available: boolean;
  reason?: string;
}

export interface InsightsQuery extends AnalyticsScopeQuery {
  agent: string;
}

export interface InsightsResponse {
  connectorId: string;
  label: string;
  from: string;
  to: string;
  sessions: number;
  findings: InsightFinding[];
  detectors: InsightDetectorStatus[];
  config: HarnessConfigTarget[];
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

export const LIVE_WINDOW_MINUTES = [5, 15, 60] as const;
export const LIVE_DEFAULT_WINDOW_MINUTES = 15;

export type LiveState = 'idle' | 'working' | 'tool' | 'subagents' | 'ended' | 'unknown';

export interface LiveOpenTool {
  name: string;
  input: unknown;
  sinceMs?: number;
}

export interface LiveSession {
  meta: SessionMeta;
  state: LiveState;
  lastWriteMs: number;
  stateSinceMs?: number;
  openTool?: LiveOpenTool;
  subagents: { running: number; done: number };
  usageGranularity: AgentUsageGranularity;
  lastText?: string;
  runs: LiveRun[];
  toolErrors?: number;
  activity?: LiveMinuteCount[];
  compactions?: LiveCompaction[];
  costMinutes?: LiveMinuteCost[];
}

export interface LiveMinuteCount {
  minute: number;
  count: number;
}

export interface LiveMinuteCost {
  minute: number;
  costUsd: number;
}

export interface LiveCompaction {
  at?: number;
  preTokens?: number;
}

export interface LiveRun {
  agentId: string;
  agentType: string;
  description: string;
  active: boolean;
  state: LiveState;
  openTool?: LiveOpenTool;
  lastItemMs?: number;
  parentAgentId?: string;
}

export interface LiveFinished {
  meta: SessionMeta;
  lastWriteMs: number;
  usageGranularity: AgentUsageGranularity;
}

export interface LiveQuery {
  windowMin?: number;
  detail?: 'full';
}

export interface LiveResponse {
  windowMinutes: number;
  sessions: LiveSession[];
  truncated: number;
  finished: LiveFinished[];
}

export interface LiveCountResponse {
  windowMinutes: number;
  count: number;
}

export type AgentMessageKind = 'spawn' | 'message' | 'result' | 'notification' | 'wait' | 'stop';

export type AgentMessageSignal = 'mid-run' | 'spawn-result' | 'none';

export interface AgentMessage {
  kind: AgentMessageKind;
  from: string;
  to?: string;
  at?: number;
  text?: string;
  status?: string;
  anchorUuid?: string;
  anchorAgentId?: string;
}

export interface LiveSessionDetail {
  session: LiveSession;
  messages: AgentMessage[];
  messageSignal: AgentMessageSignal;
}
