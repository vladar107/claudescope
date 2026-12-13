/**
 * API contract — request query shapes and response bodies for the server's
 * `/api/*` routes. Imported by both server (to implement) and web (to consume).
 */

import type { ModelId } from './events.js';
import type { SubagentRun, ThreadItem } from './thread.js';

// ---------------------------------------------------------------------------
// Domain summaries
// ---------------------------------------------------------------------------

/** Per-agent (connector) slice of a project's totals. */
export interface AgentBreakdown {
  /** Agent connector id, e.g. `claude-code` or `codex`. */
  connectorId: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
}

/** Sessions of a project per client surface they were started from. */
export interface SurfaceBreakdown {
  /** Raw surface value, e.g. `cli` or `claude-desktop`. */
  surface: string;
  sessionCount: number;
}

/** Sessions of a project per machine they were recorded on. */
export interface MachineBreakdown {
  /** Machine id (as `SessionMeta.machineId`). */
  machineId: string;
  /** That machine's current name (as `SessionMeta.machineName`); absent when the machine is unknown. */
  machineName?: string;
  sessionCount: number;
}

/** Aggregated metadata for a project (a distinct real `cwd`). */
export interface ProjectMeta {
  /** Stable id derived from the canonical cwd. */
  id: string;
  cwd: string;
  /** Human-friendly name (typically the last path segment of cwd). */
  displayName: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
  /** ISO timestamp of the most recent activity. */
  lastActive: string;
  /** Distinct agent connector ids whose sessions live under this cwd. */
  connectorIds: string[];
  /** Per-agent breakdown of the project totals, sorted by tokens desc. */
  agents: AgentBreakdown[];
  /**
   * Per-surface session counts, sorted by count desc then surface. Always an
   * array, empty when no session in the project records a surface; sessions
   * without one are not counted (see `SessionMeta.surface`).
   */
  surfaces: SurfaceBreakdown[];
  /**
   * Per-machine session counts: the local machine first, then the others by
   * name (the order of `GET /api/machines`). Always an array.
   */
  machines: MachineBreakdown[];
  /**
   * Every machine whose sessions sit in this project: the local machine (its
   * cwd is the project's) when it has sessions here, and each remote
   * `(machine, cwd)` grouped here, linked or not. Local first, then by machine
   * name, then cwd. Present only when more than one machine is known.
   */
  sources?: ProjectSource[];
}

/** What joined a remote project to a local one: a user rule, or the same path under each machine's home dir. */
export type ProjectLinkKind = 'manual' | 'home-path';

/** One machine's part of a project (see {@link ProjectMeta.sources}). */
export interface ProjectSource {
  machineId: string;
  machineName: string;
  isLocal: boolean;
  /** The project's cwd on that machine. */
  cwd: string;
  /** How a remote source joined this project; absent for a local source and for a remote project shown on its own. */
  link?: ProjectLinkKind;
  /** A saved manual rule for this source: 'link' or 'separate'. */
  rule?: 'link' | 'separate';
}

/**
 * PUT /api/project-links: group a remote project under a local one, or keep
 * it apart. DELETE /api/project-links?machineId=&remoteCwd= clears the rule
 * back to automatic matching.
 */
export interface ProjectLinkRequest {
  machineId: string;
  /** The project's cwd as the remote machine recorded it. */
  remoteCwd: string;
  /** A local project cwd, or null to keep the remote project separate. */
  localCwd: string | null;
}

/** Answer to PUT and DELETE /api/project-links. */
export interface ProjectLinkResponse {
  /** Id of the project the remote source belongs to after the change. */
  projectId: string;
}

/** Aggregated metadata for a single session. */
export interface SessionMeta {
  id: string;
  projectId: string;
  /** Human-friendly project name (last path segment of the project cwd). */
  projectDisplayName: string;
  title: string;
  /**
   * True when `title` was derived from the (cleaned) first user message rather
   * than a real stored title — e.g. Codex/pi sessions, which store no title.
   * Lets the UI mark it "untitled · from first message". Optional/back-compat.
   */
  titleDerived?: boolean;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
  totalCostUsd: number;
  models: ModelId[];
  /** Distinct model providers recorded on the session's assistant events (may be empty). */
  providers: string[];
  /** True when any recorded provider is zero-rated in pricing (a local runtime) — drives the "local" badge. */
  hasLocalProvider?: boolean;
  gitBranch?: string;
  prUrl?: string;
  sizeBytes: number;
  /** True when a sidechain/subagent subdirectory accompanies the session. */
  hasSidechain: boolean;
  /** Agent that produced this session, e.g. `claude-code` or `codex`. */
  connectorId: string;
  /**
   * Prompt size (input + cache read + cache write) of the last main-thread
   * assistant turn — the session's context as of that turn. Absent when the
   * agent's format has no per-response usage (Copilot, Antigravity, Junie).
   */
  contextTokens?: number;
  /** Context window of the model at that turn, when pricing knows it. */
  contextWindow?: number;
  /**
   * Main-thread context compactions. Absent when the agent's format carries no
   * compaction marker (opencode, Grok, Antigravity, Junie) — distinct from 0.
   */
  compactionCount?: number;
  /**
   * The raw client the session was started from (`cli`, `claude-desktop`,
   * `claude-vscode`, `sdk-*`). Absent for agents that don't record one, and for
   * sessions whose rows carry no such field.
   */
  surface?: string;
  /** Id of the machine the session was recorded on (see {@link MachineInfo}). */
  machineId?: string;
  /** That machine's current name, looked up at read time; absent when the machine is unknown. */
  machineName?: string;
}

/** A machine whose sessions the index holds: this one, or one synced from a mirror. */
export interface MachineInfo {
  id: string;
  name: string;
  isLocal: boolean;
}

/** GET /api/machines: the local machine first, then the others by name. */
export type MachinesResponse = MachineInfo[];

/** A single full-text search hit. */
export interface SearchResult {
  sessionId: string;
  projectId: string;
  title: string;
  /** Snippet with matched terms highlighted (HTML `<mark>`), or raw text with `format=plain`. */
  snippet: string;
  /** BM25 relevance score; 0 for `literal` hits, which are ordered by recency. */
  score: number;
  messageUuid: string;
  role: string;
  /** Agent of the hit's session (as `SessionMeta.connectorId`). */
  connectorId?: string;
  /** End of the hit's session (as `SessionMeta.endedAt`). */
  endedAt?: string;
  /** Estimated cost of the hit's whole session (as `SessionMeta.totalCostUsd`). */
  totalCostUsd?: number;
  /** Machine of the hit's session (as `SessionMeta.machineId`). */
  machineId?: string;
  /** That machine's current name (as `SessionMeta.machineName`). */
  machineName?: string;
}

/** One row of an analytics aggregation, grouped per `groupBy`. */
export interface AnalyticsRow {
  /** The group key value (project id, model id, or YYYY-MM-DD day). */
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  /** cache_read / (cache_read + input), in [0, 1]. */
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

// ---------------------------------------------------------------------------
// Request query parameter shapes
// ---------------------------------------------------------------------------

export type SessionSort = 'recent' | 'oldest' | 'tokens' | 'cost' | 'messages' | 'context';

export interface SessionsQuery {
  project?: string;
  sort?: SessionSort;
  /** Case-insensitive substring match on the title, git branch, id, or model. */
  q?: string;
  /** Filter to a single agent connector id, e.g. `codex`. */
  agent?: string;
  /** Exact match on the session's recorded git branch. */
  branch?: string;
  /** Exact match on the session's surface (the Claude Code client it started from), e.g. `claude-desktop`. */
  surface?: string;
  /** Only sessions recorded on this machine id; an unknown id matches nothing. */
  machine?: string;
  /** Max rows returned (default 50, max 500). */
  limit?: number;
  /** Rows to skip before the page (default 0). */
  offset?: number;
}

/**
 * Response header on GET /api/sessions carrying the number of rows that match
 * the query before `limit`/`offset` — the body stays `SessionMeta[]`, so a
 * paging client reads the total from here.
 */
export const SESSIONS_TOTAL_HEADER = 'x-total-count';

/**
 * Windowing params for GET /api/sessions/:id — agent/CLI consumers slice large
 * sessions instead of downloading megabytes. `around` (a message uuid, e.g.
 * from a search hit) takes precedence over `offset`/`limit`. No params = the
 * full session, unchanged (the web UI's default).
 */
export interface SessionDetailQuery {
  /** 0-based index into the top-level thread. */
  offset?: number;
  /** Max thread items returned. */
  limit?: number;
  /** Center the window on this message uuid (`radius` items each side). */
  around?: string;
  /** Items on each side of `around` (default 10). */
  radius?: number;
  /** Return only the last N turns; exclusive with `offset`/`limit`/`around`. */
  tail?: number;
  /** Cap tool input/result strings at this many chars (with a truncation marker). */
  maxToolChars?: number;
}

export type SearchType = 'user' | 'assistant' | 'all';

/**
 * Where full-text search looks:
 * - `sessions` — transcripts only (default; the original behavior).
 * - `all` — transcripts **and** agent memory.
 * - `memory` — agent memory only.
 */
export type SearchScope = 'sessions' | 'all' | 'memory';

/**
 * Snippet rendering: `html` (default) escapes and wraps matches in `<mark>`;
 * `plain` returns the raw text window (for agent/CLI consumers).
 */
export type SnippetFormat = 'html' | 'plain';

export interface SearchQuery {
  q: string;
  project?: string;
  type?: SearchType;
  scope?: SearchScope;
  format?: SnippetFormat;
  /**
   * Exact mode: a case-insensitive substring match of the whole query over
   * transcript text, failed tool-result text, tool names and skill names,
   * newest first. No BM25 ranking — for error messages and identifiers that
   * tokenized search dilutes, and for the columns FTS doesn't index.
   */
  literal?: boolean;
  /**
   * Machine id: only that machine's session hits, and memory hits only for the
   * local machine (memory is read from this machine's home dirs).
   */
  machine?: string;
}

export type AnalyticsGroupBy = 'project' | 'model' | 'day' | 'agent';

/** Shared date-range semantics for every analytics endpoint. */
export interface AnalyticsDateRangeQuery {
  /**
   * Inclusive ISO date/time lower bound. Date-only values are interpreted as
   * calendar days in `timeZone`; timestamps with an offset identify an instant.
   */
  from?: string;
  /**
   * Inclusive ISO date/time upper bound. A date-only value includes the whole
   * calendar day in `timeZone`.
   */
  to?: string;
  /** IANA time zone for date-only bounds and local-day grouping (default UTC at the raw HTTP API). */
  timeZone?: string;
  /** Only sessions recorded on this machine id; an unknown id matches nothing. */
  machine?: string;
}

/** GET /api/analytics query parameters; bounds filter event timestamps. */
export interface AnalyticsQuery extends AnalyticsDateRangeQuery {
  groupBy: AnalyticsGroupBy;
  /** Project id (from /api/projects): restrict every grouping to that project's sessions. */
  project?: string;
}

/** GET /api/analytics/digest query parameters; bounds filter session start timestamps. */
export type DigestQuery = AnalyticsDateRangeQuery;

// ---------------------------------------------------------------------------
// Session efficiency (per-session ratios)
// ---------------------------------------------------------------------------

/** Sortable columns for the session-efficiency table. */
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

/** Sort direction. */
export type SortDir = 'asc' | 'desc';

/** One session's efficiency row. Per-response ratios are always defined (D ≥ 1). */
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
  /** D — deduped assistant responses. */
  responses: number;
  totalTokens: number;
  costUsd: number;
  toolCallCount: number;
  /** cache_read / (cache_read + cache_write + input), in [0, 1]. */
  cacheHitRatio: number;
  costPerResponse: number;
  tokensPerResponse: number;
  toolCallsPerResponse: number;
  /** Context at the last main-thread turn; null when the agent has no per-response usage. */
  contextTokens: number | null;
  /** Window of the model at that turn, when pricing knows it. */
  contextWindow: number | null;
  /** Main-thread compactions; null when the agent's format has no compaction marker. */
  compactionCount: number | null;
}

/**
 * Median + quartiles for one numeric column, over the FULL filtered set (not
 * just the returned rows). q1/q3 are the basis for the UI's IQR outlier fences.
 */
export interface SessionEfficiencyStat {
  median: number;
  q1: number;
  q3: number;
}

/** GET /api/analytics/sessions */
export interface SessionEfficiencyResponse {
  /** Top-N rows by the requested sort. */
  rows: SessionEfficiencyRow[];
  summary: {
    /** Qualifying sessions (post minResponses + date filter). */
    sessionCount: number;
    /** Total cost across the full filtered set. */
    totalCostUsd: number;
    /** Sum of the 3 highest session costs — for the spend-concentration insight. */
    top3CostUsd: number;
    /**
     * Per-column median + quartiles over the full filtered set. The UI shows the
     * median as the pinned reference row and derives IQR outlier fences from
     * q1/q3 for the cache-hit / $-per-response / tools-per-response columns.
     */
    columns: {
      responses: SessionEfficiencyStat;
      costUsd: SessionEfficiencyStat;
      costPerResponse: SessionEfficiencyStat;
      toolCallCount: SessionEfficiencyStat;
      toolCallsPerResponse: SessionEfficiencyStat;
      cacheHitRatio: SessionEfficiencyStat;
      /** Over sessions with a known context only. */
      contextTokens: SessionEfficiencyStat;
      /** Over sessions whose agent records compactions only. */
      compactionCount: SessionEfficiencyStat;
    };
  };
}

// ---------------------------------------------------------------------------
// Response bodies
// ---------------------------------------------------------------------------

/** GET /api/projects */
export type ProjectsResponse = ProjectMeta[];

/** GET /api/sessions */
export type SessionsResponse = SessionMeta[];

/**
 * The command(s) to reopen a session in the agent's own CLI, for the user to
 * copy and run. Present only when the session's connector knows a resume command
 * (all current agents). Built server-side from the indexed session id + cwd.
 */
export interface ResumeInfo {
  /** Working directory the command runs in. */
  cwd: string;
  /** POSIX command that appends to the original session. */
  resumeCommand: string;
  /** POSIX command that forks into a new session; absent when the agent has no CLI fork. */
  forkCommand?: string;
}

/**
 * Which slice of the thread a windowed session detail covers. Present only when
 * the request carried windowing params (`offset`/`limit`/`around`).
 */
export interface SessionWindow {
  /** 0-based index of the first returned thread item. */
  offset: number;
  /** Number of thread items returned. */
  limit: number;
  /** Total top-level thread items in the session. */
  total: number;
  /** For `around` requests: false when the uuid could not be located. */
  anchorFound?: boolean;
}

/** GET /api/sessions/:id */
export interface SessionDetailResponse {
  meta: SessionMeta;
  /** The main transcript thread (subagent turns are NOT inlined here). */
  thread: ThreadItem[];
  /** Subagent runs, each linked to its spawn point via `toolUseId`/`spawnUuid`. */
  subagents: SubagentRun[];
  /** Resume/fork commands for this session, when the connector supports it. */
  resume?: ResumeInfo;
  /** Present when the response is a window over the thread (see {@link SessionWindow}). */
  window?: SessionWindow;
}

/** GET /api/sessions/:id/fingerprint */
export interface SessionFingerprintResponse {
  /**
   * Opaque change token over the session's files (live-statted per request).
   * Compare-only — clients must not parse it.
   */
  fingerprint: string;
  /** Max mtime (ms epoch) across the session's files; 0 when none could be statted. */
  lastModifiedMs: number;
}

/** A full-text search hit in agent memory (instruction file or distilled fact). */
export interface MemorySearchHit {
  connectorId: string;
  /** Human-friendly agent label. */
  label: string;
  /** `global` instruction file/handbook, or a per-project `project` fact. */
  scope: 'global' | 'project';
  /** Present for project facts; absent for global memory. */
  projectId?: string;
  projectDisplayName?: string;
  title: string;
  category?: string;
  /** Snippet with matched terms in `<mark>` (HTML-escaped), or raw text with `format=plain`. */
  snippet: string;
  /** Source path, home contracted to `~`. */
  sourcePath: string;
  /** Claude facts: the session that produced the fact (deep-link). */
  originSessionId?: string;
}

/** GET /api/search */
export interface SearchResponse {
  sessions: SearchResult[];
  memory: MemorySearchHit[];
}

/** One read-only source directory backing an agent connector. */
export interface SourceInfo {
  /** Connector id, e.g. `claude-code` or `codex`. */
  id: string;
  /** Human-friendly agent label. */
  label: string;
  /** Source directory, with the home dir contracted to `~`. */
  path: string;
}

/** GET /api/sources */
export type SourcesResponse = SourceInfo[];

/** GET /api/analytics */
export interface AnalyticsResponse {
  rows: AnalyticsRow[];
  totals: AnalyticsTotals;
}

export type ImpactGroupBy = 'agent' | 'day' | 'file';

/**
 * One code-impact aggregation row: agent-reported churn from canonical
 * Edit/MultiEdit/Write tool calls (deduped across fork copies at index time).
 * NOT git truth — reverted/overwritten edits count each time they were made.
 */
export interface ImpactRow {
  /** The group key value (connector id, YYYY-MM-DD day, or file path). */
  key: string;
  additions: number;
  deletions: number;
  /** Edit-bearing tool calls in the group. */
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

/** GET /api/analytics/impact */
export interface ImpactResponse {
  rows: ImpactRow[];
  totals: ImpactTotals;
}

/** POST /api/reindex */
export interface ReindexResponse {
  reindexed: number;
  /**
   * Files the pass could not load (each isolated and skipped). Non-zero means
   * the index is STALE for those files, not that nothing changed — without this
   * a fully-failing pass is indistinguishable from a genuinely idle one.
   */
  failed: number;
  durationMs: number;
}

/** Live per-pass indexing progress: changed files loaded vs. total to load. */
export interface IndexingProgress {
  processed: number;
  total: number;
}

/** GET /api/health */
export interface HealthResponse {
  status: 'ok';
  version: string;
  /** True once the initial index build (or a post-rebuild pass) has finished. */
  ready: boolean;
  /**
   * Monotonic counter bumped whenever a reindex pass changed indexed data.
   * Clients refetch when it differs from the last value they saw (inequality,
   * not greater-than — the counter resets on daemon restart).
   */
  dataVersion: number;
  /** Present while a reindex pass is loading changed files. */
  indexing?: IndexingProgress;
  /** Latest published version, when the daemon knows it is newer than itself. */
  updateAvailable?: string;
  /** Compact indexer lifecycle state (full status lives on the action responses). */
  indexer?: Pick<IndexerStatus, 'state' | 'paused' | 'intervalMs'>;
}

// ---------------------------------------------------------------------------
// Settings & lifecycle
// ---------------------------------------------------------------------------

/** Where an effective setting value came from (precedence: env > file > default). */
export type SettingSource = 'env' | 'file' | 'default';

export type SettingValue = string | number | boolean;

/** One editable setting row, driven by the server-side registry. */
export interface EditableSetting {
  /** Registry key, e.g. `claudeProjectsDir`. */
  key: string;
  /** Human label, e.g. `Claude Code sessions`. */
  label: string;
  group: 'sources' | 'indexing' | 'startup' | 'sync';
  type: 'path' | 'number' | 'boolean' | 'string';
  /** The env var that overrides this setting, e.g. `CLAUDE_PROJECTS_DIR`.
   *  Absent for settings with no env layer (e.g. `openBrowser`, whose
   *  `OPEN_BROWSER` env var is an internal launcher contract, not an override). */
  envVar?: string;
  /** The value currently in effect after precedence resolution. */
  effective: SettingValue;
  source: SettingSource;
  /** Saved settings.json value, when present (may be shadowed by env). */
  fileValue?: SettingValue;
  defaultValue: SettingValue;
  /** False → change takes effect on the next `claudescope start`. */
  live: boolean;
  /** Paths only: whether the effective path exists on disk. */
  exists?: boolean;
  /** Sources only: the connector this dir feeds, for UI labeling. */
  connectorId?: string;
}

/** A config value shown for transparency but not editable from the UI. */
export interface ReadOnlySetting {
  key: string;
  label: string;
  envVar?: string;
  value: string | number;
  source: SettingSource;
}

/** GET /api/settings */
export interface SettingsResponse {
  schemaVersion: number;
  editable: EditableSetting[];
  readOnly: ReadOnlySetting[];
}

/** PUT /api/settings — `null` clears a key back to its default. */
export interface SettingsUpdateRequest {
  set: Record<string, SettingValue | null>;
}

export interface SettingsUpdateResponse {
  /** Fresh post-save snapshot. */
  settings: SettingsResponse;
  applied: { key: string; live: boolean }[];
  warnings: { key: string; message: string }[];
}

/** Indexer lifecycle state (the poller + reindex engine, not the process). */
export interface IndexerStatus {
  state: 'building' | 'watching' | 'paused' | 'indexing';
  /** Runtime-only pause flag — not persisted; a restart resumes indexing. */
  paused: boolean;
  /** Effective auto-reindex interval (0 = disabled). */
  intervalMs: number;
  /** ISO timestamp of the last completed pass, if any. */
  lastPassAt: string | null;
  lastPass: ReindexResponse | null;
  rebuilding: boolean;
}

/** POST /api/index/rebuild → 202 */
export interface RebuildStartedResponse {
  started: true;
}

/** POST /api/pricing/refresh */
export interface PricingRefreshResponse {
  fetchedAt: string;
  modelCount: number;
  changed: number;
  /** Snapshot path, home dir contracted to `~`. */
  path: string;
}

/** GET /api/system — per-process statics for the Status/Update cards. */
export interface SystemInfoResponse {
  version: string;
  /** Latest published version, or null when offline / dev build. */
  latestVersion: string | null;
  updateAvailable: boolean;
  installMethod: 'npm' | 'brew' | 'nix';
  /** Exact upgrade command for the detected install method. */
  updateCommand: string;
  /** ISO timestamp of process start, for uptime display. */
  startedAt: string;
  dataVersion: number;
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/** What a sync status error is about. Each code carries a fixed message, never a raw error text. */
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
  /** ISO timestamp. */
  at: string;
  /** With `s3`: the S3 error code (e.g. `AccessDenied`) and HTTP status. */
  s3Code?: string;
  httpStatus?: number;
}

export interface SyncPushStatus {
  /** ISO timestamp of the push's end. */
  at: string;
  outcome: 'pushed' | 'unchanged' | 'skipped' | 'failed';
  filesUploaded: number;
  segmentsUploaded: number;
  bytesUploaded: number;
  /** Selected files left out of the push (unreadable, changed while reading, ...). */
  skippedFiles: number;
}

export interface SyncPullMachine {
  machineId: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'absent';
  /** With `skipped`: the download skip reason (`decrypt`, `too-new`, ...). */
  reason?: string;
}

export interface SyncPullStatus {
  /** ISO timestamp of the pull's end. */
  at: string;
  outcome: 'done' | 'failed';
  machines: SyncPullMachine[];
  bytesDownloaded: number;
  filesWritten: number;
  filesPruned: number;
}

export interface SyncStatus {
  /** In memory only: a restart never reports a run as still going. */
  running: { push: boolean; pull: boolean; purge: boolean };
  lastPush?: SyncPushStatus;
  lastPull?: SyncPullStatus;
  lastPushError?: SyncError;
  lastPullError?: SyncError;
  /**
   * Approximate stored bytes: plaintext sizes of this machine's manifest and
   * of the mirrors the last pull reported. Grace-period segments and
   * forgotten machines are not counted.
   */
  bucketBytes: number;
}

/** What sync still needs before it can run. */
export type SyncMissing = 'endpoint' | 'bucket' | 'accessKeyId' | 'secretAccessKey' | 'passphrase';

/** GET /api/sync. Secrets appear only as booleans. */
export interface SyncResponse {
  machineId: string;
  target: { endpoint: string; region: string; bucket: string; accessKeyId: string } | null;
  secretSet: boolean;
  keysSet: boolean;
  missing: SyncMissing[];
  download: boolean;
  pushIntervalMs: number;
  pullIntervalMs: number;
  /** Opted-in projects, as `sessions.project_cwd` values. */
  projects: string[];
  forgotten: { id: string; name?: string }[];
  status: SyncStatus;
}

/** PUT /api/sync/credentials. `null` clears the saved secret. */
export interface SyncCredentialsRequest {
  secretAccessKey: string | null;
}

/** POST /api/sync/passphrase. `create` initialises an empty bucket. */
export interface SyncPassphraseRequest {
  passphrase: string;
  create?: boolean;
}

/** PUT /api/sync/projects */
export interface SyncProjectsRequest {
  projects: string[];
}

/** 202 from POST /api/sync/push and /api/sync/pull: the run goes on in the background. */
export interface SyncRunStartedResponse {
  started: true;
}

/** 200 from POST /api/sync/uploads/purge: every project is off and this machine's uploads are gone. */
export interface SyncPurgeResponse extends SyncResponse {
  purged: { objectsDeleted: number; bytesDeleted: number };
}

/** Error codes of the /api/sync routes. */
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

/** Error body of the /api/sync routes: a fixed code, never request or raw error text. */
export interface SyncApiError {
  error: SyncApiErrorCode;
  /** With `not-configured`: what sync still needs. */
  missing?: SyncMissing[];
  /** With `s3`: the mapped storage error. */
  syncError?: SyncError;
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * Where a piece of memory came from:
 * - `user-authored` — instruction files the user wrote (CLAUDE.md, AGENTS.md).
 * - `agent-authored` — memory the agent distilled on its own (Claude facts,
 *   Codex's memories handbook).
 */
export type MemoryProvenance = 'user-authored' | 'agent-authored';

/**
 * Structural shape of a memory item:
 * - `fact` — a single typed fact with frontmatter (Claude `memory/*.md`).
 * - `document` — a named markdown/JSON file rendered whole (Codex `MEMORY.md`).
 */
export type MemoryKind = 'fact' | 'document';

/**
 * One unit of memory from an agent. Read live from disk (never indexed). For
 * Claude facts, `category` is one of `user` | `feedback` | `project` |
 * `reference`; other agents may use free-form categories.
 */
export interface MemorySource {
  provenance: MemoryProvenance;
  kind: MemoryKind;
  /** Fact name or document label, e.g. `cost-double-counting` or `Codex handbook`. */
  title: string;
  /** One-line description (Claude facts), when present. */
  description?: string;
  /** Fact type (Claude) or category; see {@link MemorySource}. */
  category?: string;
  /** Markdown body, rendered read-only. */
  markdown: string;
  /** Source path with the home dir contracted to `~`, for provenance display. */
  sourcePath: string;
  /** ISO timestamp of last modification (file mtime). */
  updatedAt: string;
  /** Claude: the session that produced this fact — a deep-link target. */
  originSessionId?: string;
  /** Claude: `[[wiki-link]]` fact names referenced in the body. */
  relatedNames?: string[];
  /** True when the store exists but is an empty scaffold (no content yet). */
  empty?: boolean;
}

/** Global, cross-project memory contributed by one connector. */
export interface GlobalMemory {
  connectorId: string;
  /** Human-friendly agent label, e.g. `Claude Code`. */
  label: string;
  sources: MemorySource[];
}

/** Memory for one project from one connector. */
export interface ProjectAgentMemory {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}

/** Per-project memory grouped by agent. */
export interface ProjectMemory {
  projectId: string;
  /** Human-friendly project name, when the project is known to the index. */
  displayName?: string;
  byAgent: ProjectAgentMemory[];
}

/** Which projects have any agent memory, with per-connector counts. */
export interface ProjectMemorySummary {
  projectId: string;
  displayName: string;
  counts: { connectorId: string; count: number }[];
}

/**
 * A one-line content preview of a connector's most-recently-updated memory item,
 * for the memory landing card. Absent on the parent when the agent has no content.
 */
export interface MemoryPreview {
  title: string;
  category?: string;
  /** One-line description if present, else a short plain-text excerpt of the body. */
  description?: string;
  provenance: MemoryProvenance;
  kind: MemoryKind;
  scope: 'global' | 'project';
}

/**
 * Per-connector rollup for the memory landing page: counts plus a content
 * preview, listed for every agent detected on the current machine. Detected
 * agents that keep no memory store have `supported: false`.
 */
export interface MemoryConnectorOverview {
  connectorId: string;
  label: string;
  /** False when this agent keeps no memory store at all (no memory provider). */
  supported: boolean;
  /** Count of global user-authored instruction files (global sources). */
  globalFiles: number;
  /** Number of projects where this agent has any memory. */
  projectsWithFacts: number;
  /** Total memory items this agent contributes across all projects. */
  totalFacts: number;
  /** Most-recently-updated memory item (by mtime), for a one-line content preview. Absent when the agent has no content. */
  preview?: MemoryPreview;
}

/** GET /api/memory */
export interface MemoryResponse {
  global: GlobalMemory[];
  projects: ProjectMemorySummary[];
  /** One rollup per locally detected agent connector, for the landing-page cards. */
  connectors: MemoryConnectorOverview[];
}

/** GET /api/projects/:projectId/memory */
export type ProjectMemoryResponse = ProjectMemory;

// ---------------------------------------------------------------------------
// Skills — installed agent skills (SKILL.md), read live from agent home dirs
// ---------------------------------------------------------------------------

/**
 * Where an installed skill comes from:
 * - `user` — the agent's own user-level skills dir (`~/.claude/skills`, …).
 * - `plugin` — shipped by an installed plugin (Claude Code's and Codex's
 *   plugin caches).
 * - `shared` — a dir the agent reads but does not own: the cross-agent
 *   `~/.agents/skills`, or another agent's skills dir (opencode reads
 *   `~/.claude/skills`).
 * - `system` — bundled with the agent itself (Codex's `.system`, Junie's
 *   `versions/<build>/skills`).
 */
export type SkillOrigin = 'user' | 'plugin' | 'shared' | 'system';

/** The plugin that ships a skill (origin `plugin`). */
export interface SkillPlugin {
  name: string;
  marketplace?: string;
  version?: string;
}

/**
 * Invocation figures for one skill from the index (`events.skill_names`).
 * Absent on a skill when the agent's format never records a skill invocation —
 * never a fabricated 0.
 */
export interface SkillUsage {
  calls: number;
  sessions: number;
  /** ISO timestamp of the latest invocation. */
  lastUsedAt?: string;
}

/**
 * One skill an agent can load, read live from its home dir (never indexed).
 * `name` is the name usage is recorded under — a plugin-shipped skill is
 * `plugin:skill` for every agent, matching the `skill_names` column — so one
 * skill lines up across agents and usage joins by name.
 */
export interface InstalledSkill {
  name: string;
  /** Frontmatter `description`, when present. */
  description?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  /** The skill dir (or file) as the agent sees it, home contracted to `~`. */
  sourcePath: string;
  /** Resolved target when `sourcePath` goes through a symlink; absent otherwise. */
  realPath?: string;
  /** ISO mtime of the SKILL.md. */
  updatedAt: string;
  /** Other agents that read the very same install (same resolved path). */
  visibleTo: string[];
  usage?: SkillUsage;
}

/**
 * A skill the transcripts show loaded but that is installed nowhere this
 * agent's home dir reaches — installed at repository level (project-scoped),
 * or removed since. The UI calls this "used but not installed globally".
 */
export interface UnlocatedSkill {
  name: string;
  usage: SkillUsage;
}

/** Every skill one agent can see, plus the invoked-but-unlocated ones. */
export interface AgentSkills {
  connectorId: string;
  label: string;
  /** False when this agent's format records no skill invocation (every `usage` is absent). */
  usageSignal: boolean;
  /** How usage is counted when it is not a native call, or why it is unavailable. */
  usageNote?: string;
  skills: InstalledSkill[];
  unlocated: UnlocatedSkill[];
}

/**
 * Per-connector rollup for the skills landing page, listed for every agent
 * detected on the current machine. Agents that keep no skills store have
 * `supported: false`; `used`/`neverUsed` only mean something when
 * `usageSignal` is true.
 */
export interface SkillsConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
  /** Most-recently-updated skill, for a one-line preview. */
  preview?: { name: string; description?: string };
}

/** GET /api/skills */
export interface SkillsResponse {
  connectors: SkillsConnectorOverview[];
  agents: AgentSkills[];
}

// ---------------------------------------------------------------------------
// Subagents — custom subagent definitions, read live from agent home dirs
// ---------------------------------------------------------------------------

/**
 * One subagent definition an agent can spawn, read live from its home dir
 * (never indexed). `name` is the name a spawn records it under
 * (`events.subagent_names`); a plugin-shipped Claude Code agent is
 * `plugin:agent`. Origins mean what they mean for skills ({@link SkillOrigin}).
 */
export interface InstalledSubagent {
  name: string;
  /** Frontmatter / config `description`, when present. */
  description?: string;
  /** Model the definition pins, as written (`haiku`, `inherit`, a full id, …). */
  model?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  /** The definition file as the agent sees it, home contracted to `~`. */
  sourcePath: string;
  /** Resolved target when `sourcePath` goes through a symlink; absent otherwise. */
  realPath?: string;
  /** ISO mtime of the definition file. */
  updatedAt: string;
  /** Other agents that read the very same definition (same resolved path). */
  visibleTo: string[];
  /** Spawn figures; absent when the agent's format records no subagent spawn. */
  usage?: SkillUsage;
}

/**
 * A subagent the transcripts show spawned but that no definition in this
 * agent's home dir names — a built-in agent, a project-level definition, or
 * one removed since.
 */
export interface UnlocatedSubagent {
  name: string;
  usage: SkillUsage;
}

/** Every subagent one agent can see, plus the spawned-but-unlocated ones. */
export interface AgentSubagents {
  connectorId: string;
  label: string;
  /** False when this agent's format records no subagent spawn (every `usage` is absent). */
  usageSignal: boolean;
  /** Why usage is unavailable or how it is counted, when that needs saying. */
  usageNote?: string;
  subagents: InstalledSubagent[];
  unlocated: UnlocatedSubagent[];
}

/**
 * Per-connector rollup for the Extensions landing card. Agents whose format
 * has no user-level subagent definitions have `supported: false`;
 * `used`/`neverUsed` only mean something when `usageSignal` is true.
 */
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

/** GET /api/subagents */
export interface SubagentsResponse {
  connectors: SubagentsConnectorOverview[];
  agents: AgentSubagents[];
}

// ---------------------------------------------------------------------------
// Extensions — MCP servers, hooks, and plugins, read live from agent home dirs
// ---------------------------------------------------------------------------

/**
 * Where an extension is declared:
 * - `user` — the agent's own global config.
 * - `project` — a per-project entry kept in a home-dir file (Claude Code's
 *   `~/.claude.json` `projects.<cwd>.mcpServers`); `project` names the cwd.
 * - `plugin` — shipped by an installed plugin; `plugin` names it.
 */
export type ExtensionScope = 'user' | 'project' | 'plugin';

export type McpTransport = 'stdio' | 'http' | 'sse' | 'unknown';

/**
 * One configured MCP server. Values that can carry credentials never reach the
 * API: `env` and header VALUES are dropped (only their key names are kept), a
 * URL keeps only scheme, host, and path (credential-looking path segments
 * redacted), and secret-looking `command`/`args` tokens are redacted.
 */
export interface InstalledMcpServer {
  name: string;
  transport: McpTransport;
  /** stdio: the executable (or full command line), redacted. */
  command?: string;
  /** stdio: arguments, redacted. */
  args?: string[];
  /** remote: `scheme://host/path` — no query, fragment, or userinfo. */
  url?: string;
  /** Names of the env vars the server is launched with — never their values. */
  envKeys?: string[];
  /** Names of the request headers sent — never their values. */
  headerKeys?: string[];
  /** False when the config disables the server; absent when enabled or unstated. */
  enabled?: boolean;
  scope: ExtensionScope;
  /** Scope `project`: the project cwd it applies to, home contracted to `~`. */
  project?: string;
  plugin?: SkillPlugin;
  /** The file that declares it, home contracted to `~`. */
  sourcePath: string;
}

/** One configured lifecycle hook (one handler of one event). */
export interface InstalledHook {
  /** The event as the agent names it (`PreToolUse`, `sessionStart`, …). */
  event: string;
  /** Tool/source matcher, when the hook narrows its event. */
  matcher?: string;
  /** Handler type as the agent names it (`command`, `http`, `prompt`, …). */
  type: string;
  /** Command handlers: the command line, secret-looking tokens redacted. */
  command?: string;
  /** HTTP handlers: `scheme://host/path` only. */
  url?: string;
  timeoutSec?: number;
  /** False when the plugin that ships it is disabled; absent otherwise. */
  enabled?: boolean;
  scope: ExtensionScope;
  plugin?: SkillPlugin;
  /** The file that declares it, home contracted to `~`. */
  sourcePath: string;
}

/**
 * How a plugin is packaged:
 * - `bundle` — a directory with a manifest (Claude-plugin layout and its
 *   relatives); `contents` says what it ships.
 * - `package` — a code package named in config (opencode npm plugin, pi
 *   package); what it does is only knowable by running it.
 * - `file` — a single code file in the agent's plugins/extensions dir.
 */
export type PluginKind = 'bundle' | 'package' | 'file';

/** What a `bundle` plugin ships. */
export interface PluginContents {
  /** Skills and commands (both load as skills). */
  skills: number;
  mcpServers: number;
  hooks: number;
}

/** One installed plugin. */
export interface InstalledPlugin {
  name: string;
  marketplace?: string;
  version?: string;
  description?: string;
  kind: PluginKind;
  /** False when installed but disabled; absent when enabled or unstated. */
  enabled?: boolean;
  /** Bundles only — code plugins' contents are unknowable without running them. */
  contents?: PluginContents;
  /** The install dir, file, or config that declares it, home contracted to `~`. */
  sourcePath: string;
}

/**
 * One detected agent's extensions. A `null` list means the agent has no such
 * concept (or no documented location for it) — "not supported", never an
 * empty list; `[]` means supported but nothing configured.
 */
export interface AgentExtensions {
  connectorId: string;
  label: string;
  mcpServers: InstalledMcpServer[] | null;
  hooks: InstalledHook[] | null;
  plugins: InstalledPlugin[] | null;
}

/** GET /api/extensions */
export interface ExtensionsResponse {
  agents: AgentExtensions[];
}

// ---------------------------------------------------------------------------
// Analytics — activity heatmap and tool usage
// ---------------------------------------------------------------------------

/** One cell of the activity punchcard: prompts in (local) day-of-week × hour. */
export interface ActivityCell {
  /** ISO day of week: 1 = Monday … 7 = Sunday. */
  dow: number;
  /** Local hour, 0–23. */
  hour: number;
  count: number;
}

/** All-time prompt streak (consecutive local calendar days with ≥1 user prompt). */
export interface StreakInfo {
  current: number;
  longest: number;
  lastActiveDay: string | null;
}

/** GET /api/analytics/activity */
export interface ActivityResponse {
  heatmap: ActivityCell[];
  streak: StreakInfo;
}

/** Which breakdown `/api/analytics/tools` computes: raw tool calls, or (`skill`)
 *  canonical `Skill` tool_use calls counted by the skill they invoked. */
export type ToolUsageKind = 'tool' | 'skill';

/** GET /api/analytics/tools query parameters; bounds filter event timestamps. */
export interface ToolUsageQuery extends AnalyticsDateRangeQuery {
  /** Which breakdown to compute (default 'tool'). */
  kind?: ToolUsageKind;
  /** Project slug id (as returned by /api/projects); omit for the whole corpus. */
  project?: string;
}

/** One bar of the tool-usage breakdown: a raw (pre-categorization) tool name,
 *  attributed to the agent that emitted it. */
export interface ToolUsageRow {
  tool: string;
  /** Connector id of the agent that made the calls (e.g. 'claude-code', 'codex'). */
  agent: string;
  count: number;
}

/** GET /api/analytics/tools */
export interface ToolUsageResponse {
  rows: ToolUsageRow[];
}

// ---------------------------------------------------------------------------
// Analytics — error/interrupt signals and the periodic digest
// ---------------------------------------------------------------------------

/** One agent's error/interrupt signals (GET /api/analytics/errors). */
export interface ErrorAnalyticsRow {
  connectorId: string;
  sessions: number;
  /** Canonical tool calls (deduped, same semantics as the tools breakdown). */
  toolCalls: number;
  /**
   * Failed tool calls (`tool_error_count` sums). `null` when the source format
   * carries no error signal (Junie, Antigravity) — "can't know", never 0.
   */
  toolErrors: number | null;
  /** toolErrors / toolCalls; null when unknowable or there are no calls. */
  errorRate: number | null;
  /**
   * User interrupts (the `[Request interrupted by user…]` transcript marker).
   * Recorded by Claude Code only — null for every other agent.
   */
  interrupts: number | null;
  interruptsPerSession: number | null;
  /** Why a metric is n/a (or skewed), when it is. */
  availabilityNote?: string;
}

/** GET /api/analytics/errors */
export interface ErrorAnalyticsResponse {
  rows: ErrorAnalyticsRow[];
}

// ---------------------------------------------------------------------------
// Analytics — per-harness insights (plan 0121)
// ---------------------------------------------------------------------------

/** Every detector the insights route runs, in report order. */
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

/** What a config target holds; a finding names the kinds its change belongs in. */
export type HarnessConfigKind = 'instructions' | 'settings' | 'hooks' | 'skills' | 'subagents' | 'mcp';

/**
 * One file or directory of a harness's own configuration. Global paths are
 * home-contracted (`~/.claude/CLAUDE.md`); project paths are relative to the
 * repository root (`CLAUDE.md`, `.github/copilot-instructions.md`).
 */
export interface HarnessConfigTarget {
  kind: HarnessConfigKind;
  scope: 'global' | 'project';
  path: string;
  /** What in the file to change, when the file holds more than one thing. */
  note?: string;
}

/** One occurrence a finding rests on, addressable with `claudescope session <id> --around <uuid>`. */
export interface InsightEvidence {
  sessionId: string;
  /** The row the occurrence is on; absent when the finding is session-level. */
  uuid?: string;
  ts?: string;
  /** Session title, for the reader. */
  title?: string;
  /** A short, redacted excerpt or measurement for this occurrence. */
  detail?: string;
}

/** One local calendar week (keyed by its Monday) of a finding's occurrences. */
export interface InsightWeek {
  week: string;
  count: number;
}

export interface InsightFinding {
  detector: InsightDetectorId;
  severity: InsightSeverity;
  /** One line naming the problem (`npm test fails with ENOENT in 9 sessions`). */
  title: string;
  /** What was measured, in a sentence. */
  detail: string;
  /** The change to consider, in words; the optimize skill drafts the exact edit. */
  suggestion: string;
  occurrences: number;
  sessions: number;
  /** Every week of the window, oldest first, zero weeks included. */
  weekly: InsightWeek[];
  /** Estimated saving if the change is made; absent when not computable. */
  estimatedSavings?: { tokens?: number; costUsd?: number; basis: string };
  /** Capped sample, most recent first. */
  evidence: InsightEvidence[];
  /** The skills, subagents or servers a finding is about, when it is about named things. */
  subjects?: string[];
  /** Where the change belongs, from the harness's config targets. */
  targets: HarnessConfigTarget[];
}

export interface InsightDetectorStatus {
  detector: InsightDetectorId;
  available: boolean;
  /** Why the detector can't run for this harness. */
  reason?: string;
}

/** GET /api/analytics/insights query parameters; `agent` is required. */
export interface InsightsQuery extends AnalyticsDateRangeQuery {
  /** Connector id of the harness to analyse. */
  agent: string;
  /** Project slug id; omit for every project. */
  project?: string;
}

/** GET /api/analytics/insights — findings for ONE harness, never mixed across agents. */
export interface InsightsResponse {
  connectorId: string;
  label: string;
  /** The resolved window (default: the last 30 local days). */
  from: string;
  to: string;
  /** This harness's sessions that started in the window. */
  sessions: number;
  /** Ranked: severity, then occurrences. */
  findings: InsightFinding[];
  /** Every detector, so an unavailable one reads as such rather than as "no findings". */
  detectors: InsightDetectorStatus[];
  /** The harness's config files a change may go into. */
  config: HarnessConfigTarget[];
}

/** Digest totals — session-atomic: a session belongs to the range its start falls in. */
export interface DigestTotals {
  sessions: number;
  activeProjects: number;
  /** Canonical assistant responses. */
  responses: number;
  /** Token/cost sums cover only agents that report usage (Antigravity none; crashed Copilot sessions none). */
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

/** A key → count line (model mix, tool mix, sessions per agent). */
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

/** Agent-reported churn over the range (see /api/analytics/impact — not git truth). */
export interface DigestImpact {
  additions: number;
  deletions: number;
  edits: number;
  filesTouched: number;
  /** Top files by churn (additions + deletions). */
  topFiles: { path: string; additions: number; deletions: number }[];
}

/** Tool-error rollup over agents whose formats record errors. */
export interface DigestErrors {
  toolCalls: number;
  toolErrors: number;
  errorRate: number | null;
  /** Agents in range whose formats carry no error signal (excluded from the counts). */
  unknownAgents: string[];
}

/** GET /api/analytics/digest */
export interface DigestResponse {
  /** Resolved inclusive range (ISO timestamps); defaults to the last 7 days. */
  from: string;
  to: string;
  totals: DigestTotals;
  topProjects: DigestProjectRow[];
  models: DigestCountRow[];
  topTools: DigestCountRow[];
  /** Sessions per agent. */
  agents: DigestCountRow[];
  biggestSession: DigestBiggestSession | null;
  /** All-time prompt streak (local days in the selected time zone) as of the range end. */
  streak: StreakInfo;
  impact: DigestImpact;
  /** null when no agent in range records tool errors. */
  errors: DigestErrors | null;
  /** Claude Code user interrupts in range; null when no Claude Code sessions. */
  interrupts: number | null;
}

// ---------------------------------------------------------------------------
// Analytics — cross-agent comparison
// ---------------------------------------------------------------------------

/**
 * How an agent records token usage — decides which comparison metrics are real
 * numbers and which are `null` ("not available", never 0):
 * - `per-response` — usage on each assistant message (claude-code, codex, pi,
 *   opencode, junie, antigravity, grok, freehand): every metric is real.
 * - `session-level` — one usage total per session (copilot, attached to the
 *   last response): session sums are real, per-response ratios are null.
 * - `none` — no token data at all (no shipped agent today): all token/cost
 *   metrics null.
 */
export type AgentUsageGranularity = 'per-response' | 'session-level' | 'none';

/**
 * One agent's row in the cross-agent comparison. A `null` metric means the
 * agent's transcripts don't carry the data (see {@link AgentUsageGranularity}
 * and `availabilityNote`) — it must never be rendered as 0.
 */
export interface AgentComparisonRow {
  connectorId: string;
  usageGranularity: AgentUsageGranularity;
  /** Human explanation of any data gap, for the UI's n/a tooltips. */
  availabilityNote?: string;
  sessions: number;
  /** Deduped assistant responses (billed API calls for per-response agents). */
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
  /** cache_read / (cache_read + cache_write + input), in [0, 1]. */
  cacheHitRatio: number | null;
  subagentSessions: number;
  /** subagentSessions / sessions; null when delegation is invisible (junie). */
  subagentShare: number | null;
  /**
   * Failed tool calls (`tool_error_count` sums). `null` when the source format
   * carries no error signal (Junie, Antigravity) — "can't know", never 0.
   */
  toolErrors: number | null;
  /** toolErrors / toolCalls; null when unknowable or there are no calls. */
  errorRate: number | null;
  /**
   * User interrupts (the `[Request interrupted by user…]` transcript marker).
   * Recorded by Claude Code only — null for every other agent.
   */
  interrupts: number | null;
}

/** Ride-along: sessions that produced a linked PR (recorded by Claude Code only). */
export interface PrLinkedStats {
  sessions: number;
  costUsd: number;
  /** costUsd / sessions; null when no PR-linked sessions are in scope. */
  costPerPrSession: number | null;
}

/** GET /api/analytics/agents */
export interface AgentComparisonResponse {
  rows: AgentComparisonRow[];
  prLinked: PrLinkedStats;
}

// ---------------------------------------------------------------------------
// Live — sessions written to recently, with a state inferred from the
// transcript tail (never from the agent process, which Claudescope never sees)
// ---------------------------------------------------------------------------

/** Allowed `windowMin` values for the live endpoints; anything else falls back to the default. */
export const LIVE_WINDOW_MINUTES = [5, 15, 60] as const;
export const LIVE_DEFAULT_WINDOW_MINUTES = 15;

/**
 * What a live session is doing, read from the last block of its last
 * main-thread item:
 * - `idle`: the agent finished — assistant text with no open tool call, a user
 *   interrupt, or a local command. Nothing is running; the next move is the user's.
 * - `working`: a user prompt, a closed tool call, or thinking only.
 * - `tool`: a tool call with no result yet (see {@link LiveSession.openTool}).
 * - `subagents`: a subagent run is still active (its own tail is not `idle`).
 * - `ended`: the agent's format recorded a session end (Copilot only).
 * - `unknown`: the tail matches no rule, or the agent's format has no usable tail.
 * "Possibly stuck" is not a state: the client derives it from the timestamps.
 */
export type LiveState = 'idle' | 'working' | 'tool' | 'subagents' | 'ended' | 'unknown';

/** An open tool call at the tail of a live session. */
export interface LiveOpenTool {
  name: string;
  /** The call's input, with long string fields capped. */
  input: unknown;
  /** Timestamp of the turn that made the call, epoch ms; absent when unparsable. */
  sinceMs?: number;
}

/** One session written to within the live window. */
export interface LiveSession {
  /** Stored metrics; capability-absent figures stay absent, never 0. */
  meta: SessionMeta;
  state: LiveState;
  /** Latest mtime across the session's files, epoch ms. */
  lastWriteMs: number;
  /** Timestamp of the last main-thread item, epoch ms — when the current state began. */
  stateSinceMs?: number;
  openTool?: LiveOpenTool;
  /** Subagent runs, split by whether each is still active. */
  subagents: { running: number; done: number };
  /**
   * How the agent records token usage, so the UI can tell "not recorded"
   * (`none`) and "lands at session end" (`session-level`) apart from a real $0.
   */
  usageGranularity: AgentUsageGranularity;
  /** The last assistant text of the main thread, capped (shown under an idle session). */
  lastText?: string;
  /** Subagent runs, active first, then most recently written. */
  runs: LiveRun[];
  /** Failed tool calls on the main thread; absent when the agent's format records no failures. */
  toolErrors?: number;
  /**
   * Thread items (main + runs) per minute over the last 30 minutes, as sparse
   * pairs keyed by absolute epoch minute (`floor(ms / 60_000)`), so a cached
   * value never goes stale as time passes. Minutes with no items are omitted.
   */
  activity?: LiveMinuteCount[];
  /** Main-thread compactions; absent when the agent's format records none. */
  compactions?: LiveCompaction[];
  /**
   * Estimated cost per minute over the last 60 minutes (canonical usage only),
   * sparse like `activity`; absent when the agent has no per-response usage.
   * From the index, so it lags by up to one reindex interval.
   */
  costMinutes?: LiveMinuteCost[];
}

export interface LiveMinuteCount {
  /** Epoch minute: `floor(ms / 60_000)`. */
  minute: number;
  count: number;
}

export interface LiveMinuteCost {
  /** Epoch minute: `floor(ms / 60_000)`. */
  minute: number;
  costUsd: number;
}

export interface LiveCompaction {
  /** Epoch ms of the compacted turn, when known. */
  at?: number;
  /** Prompt size just before the compaction, when known. */
  preTokens?: number;
}

/** One subagent run of a live session. */
export interface LiveRun {
  agentId: string;
  agentType: string;
  description: string;
  /** True while the run is still working (see `deriveLiveState` for the rule). */
  active: boolean;
  /** The run's own tail state — `tool`, `working`, or `idle`. */
  state: LiveState;
  openTool?: LiveOpenTool;
  /** Timestamp of the run's last item, epoch ms. */
  lastItemMs?: number;
  /** agentId of the run that spawned this one, when it is nested. */
  parentAgentId?: string;
}

/** A session last written to within the hour but outside the live window. Stat-only: never parsed. */
export interface LiveFinished {
  meta: SessionMeta;
  lastWriteMs: number;
  usageGranularity: AgentUsageGranularity;
}

/** Query for GET /api/live. */
export interface LiveQuery {
  /** One of {@link LIVE_WINDOW_MINUTES}; anything else uses the default. */
  windowMin?: number;
  /**
   * `full` keeps `lastText`'s newlines and caps it, and every string of an
   * `openTool.input`, at 4000 characters instead of 200. Any other value is ignored.
   */
  detail?: 'full';
}

/** GET /api/live — served with an ETag; a matching `If-None-Match` gets a 304. */
export interface LiveResponse {
  windowMinutes: number;
  /** Most recently written first. */
  sessions: LiveSession[];
  /** Candidates left out by the cap. */
  truncated: number;
  /** Recently finished sessions, newest first, capped; empty for the 1-hour window. */
  finished: LiveFinished[];
}

/** GET /api/live/count — stat-only, for the nav badge (no transcript is parsed). */
export interface LiveCountResponse {
  windowMinutes: number;
  count: number;
}

/**
 * What one message between agents was:
 * - `spawn`: a parent started a subagent (text = the prompt it sent).
 * - `message`: a message sent to an agent that already exists (Claude Code
 *   SendMessage, Codex send_message / followup_task).
 * - `result`: a subagent's final report reaching its parent.
 * - `notification`: a status notice about a subagent (Claude Code task-notification).
 * - `wait`: a parent waiting on a subagent (target may be unknown).
 * - `stop`: a parent stopping or interrupting a subagent.
 */
export type AgentMessageKind = 'spawn' | 'message' | 'result' | 'notification' | 'wait' | 'stop';

/** Which message kinds an agent's format records. */
export type AgentMessageSignal = 'mid-run' | 'spawn-result' | 'none';

/** One message between two agents of a session, in time order. */
export interface AgentMessage {
  kind: AgentMessageKind;
  /** `main` for the main thread, else the sender run's agentId. */
  from: string;
  /** `main` or the target run's agentId; absent when the target is unknown. */
  to?: string;
  /** Epoch ms; absent when the record carries no usable timestamp. */
  at?: number;
  /** Message body, capped. */
  text?: string;
  /** e.g. a notification's `completed` / `failed`, or `error` for a failed call. */
  status?: string;
  /** uuid of the thread item that records it (deep link `/sessions/:id#<uuid>`). */
  anchorUuid?: string;
  /** agentId of the run whose thread holds the anchor; absent for the main thread. */
  anchorAgentId?: string;
}

/** GET /api/live/:sessionId — one session's agents and the messages between them. */
export interface LiveSessionDetail {
  session: LiveSession;
  messages: AgentMessage[];
  messageSignal: AgentMessageSignal;
}
