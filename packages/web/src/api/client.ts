/**
 * Typed API client. One function per server endpoint, returning the shared
 * response types. All calls hit `/api/*` (the Vite dev server proxies these to
 * the Fastify backend on :4317; in prod Fastify serves both).
 */

import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import type {
  ActivityResponse,
  AgentComparisonResponse,
  AnalyticsGroupBy,
  AnalyticsResponse,
  ExtensionsResponse,
  HealthResponse,
  InsightsResponse,
  IndexerStatus,
  LiveCountResponse,
  LiveResponse,
  MachinesResponse,
  LiveSessionDetail,
  MemoryResponse,
  PricingRefreshResponse,
  ProjectLinkRequest,
  ProjectLinkResponse,
  ProjectMemoryResponse,
  ProjectsResponse,
  RebuildStartedResponse,
  ReindexResponse,
  SearchResponse,
  SearchScope,
  SearchType,
  SessionDetailResponse,
  SessionEfficiencyResponse,
  SessionFingerprintResponse,
  SessionEfficiencySort,
  SessionMeta,
  SettingsResponse,
  SettingsUpdateRequest,
  SettingsUpdateResponse,
  SortDir,
  SessionSort,
  SessionsResponse,
  SkillsResponse,
  SourcesResponse,
  SubagentsResponse,
  SyncCredentialsRequest,
  SyncPassphraseRequest,
  SyncProjectsRequest,
  SyncPurgeResponse,
  SyncResponse,
  SyncRunStartedResponse,
  SystemInfoResponse,
  ToolUsageKind,
  ToolUsageResponse,
  DigestResponse,
} from '@claudescope/shared';

/** Thrown when an `/api/*` response is not 2xx. Carries the HTTP status. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, statusText: string, body: string) {
    super(`API ${status} ${statusText}: ${body.slice(0, 200)}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** Build a query string from a record, skipping null/undefined/empty values. */
function qs(params: Record<string, string | number | undefined | null>): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    usp.set(key, String(value));
  }
  const s = usp.toString();
  return s ? `?${s}` : '';
}

interface RequestInitLite {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Resolve a 304 as `data: undefined` instead of raising. */
  allowNotModified?: boolean;
}

/**
 * Core fetch wrapper: prefixes `/api`, parses JSON, and raises {@link ApiError}
 * on non-2xx. Returns the response headers alongside the body for the few
 * endpoints that carry metadata there (e.g. the sessions total count).
 */
async function requestWithHeaders<T>(
  path: string,
  init?: RequestInitLite,
): Promise<{ data: T; headers: Headers }> {
  const headers: Record<string, string> = { Accept: 'application/json', ...init?.headers };
  const hasBody = init?.body !== undefined;
  if (hasBody) headers['Content-Type'] = 'application/json';

  const res = await fetch(`/api${path}`, {
    method: init?.method ?? 'GET',
    headers,
    body: hasBody ? JSON.stringify(init?.body) : undefined,
    signal: init?.signal,
  });

  if (res.status === 304 && init?.allowNotModified) {
    return { data: undefined as T, headers: res.headers };
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ApiError(res.status, res.statusText, text);
  }

  return { data: (await res.json()) as T, headers: res.headers };
}

/**
 * Body-only fetch wrapper. `signal` lets callers cancel in-flight requests
 * (e.g. on unmount or rapid search typing).
 */
async function request<T>(path: string, init?: RequestInitLite): Promise<T> {
  return (await requestWithHeaders<T>(path, init)).data;
}

export interface ListSessionsParams {
  project?: string;
  sort?: SessionSort;
  q?: string;
  agent?: string;
  machine?: string;
  surface?: string;
  limit?: number;
  offset?: number;
}

/** One page of sessions plus the unpaged match count from `X-Total-Count`. */
export interface ListSessionsResult {
  rows: SessionMeta[];
  total: number;
}

/** `data` is null when the server answered 304: keep what is on screen. */
export interface LiveResult {
  data: LiveResponse | null;
  etag?: string;
}

export interface LiveSessionResult {
  data: LiveSessionDetail | null;
  etag?: string;
}

export interface SearchParams {
  q: string;
  project?: string;
  type?: SearchType;
  scope?: SearchScope;
  /** Exact mode: one case-insensitive substring, newest first (`literal=true`). */
  literal?: boolean;
  /** Machine id; another machine than this one also drops memory hits. */
  machine?: string;
}

export interface AnalyticsParams {
  groupBy: AnalyticsGroupBy;
  from?: string;
  to?: string;
  timeZone?: string;
}

export interface SessionEfficiencyParams {
  project?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  sort?: SessionEfficiencySort;
  dir?: SortDir;
  limit?: number;
  minResponses?: number;
}

export const api = {
  /** GET /api/health */
  health(signal?: AbortSignal): Promise<HealthResponse> {
    return request<HealthResponse>('/health', { signal });
  },

  /** GET /api/projects */
  listProjects(signal?: AbortSignal): Promise<ProjectsResponse> {
    return request<ProjectsResponse>('/projects', { signal });
  },

  /** GET /api/sessions?project=&sort=&q=&agent=&limit=&offset= — one page + the total. */
  async listSessions(
    params: ListSessionsParams = {},
    signal?: AbortSignal,
  ): Promise<ListSessionsResult> {
    const { data, headers } = await requestWithHeaders<SessionsResponse>(
      `/sessions${qs({
        project: params.project,
        sort: params.sort,
        q: params.q,
        agent: params.agent,
        machine: params.machine,
        surface: params.surface,
        limit: params.limit,
        offset: params.offset,
      })}`,
      { signal },
    );
    // An older server (or a proxy that strips the header) reports no total; the
    // page we did get is then the only truth we have. `Number('')` and
    // `Number(null)` are 0, so the header has to be checked before parsing.
    const raw = headers.get(SESSIONS_TOTAL_HEADER);
    const total = raw && raw.trim() ? Number(raw) : Number.NaN;
    return { rows: data, total: Number.isFinite(total) ? total : data.length };
  },

  /** GET /api/machines — the local machine first, then every mirrored one. */
  listMachines(signal?: AbortSignal): Promise<MachinesResponse> {
    return request<MachinesResponse>('/machines', { signal });
  },

  /** GET /api/sessions/:id */
  getSession(id: string, signal?: AbortSignal): Promise<SessionDetailResponse> {
    return request<SessionDetailResponse>(`/sessions/${encodeURIComponent(id)}`, { signal });
  },

  /** GET /api/sessions/:id/fingerprint */
  sessionFingerprint(id: string, signal?: AbortSignal): Promise<SessionFingerprintResponse> {
    return request<SessionFingerprintResponse>(
      `/sessions/${encodeURIComponent(id)}/fingerprint`,
      { signal },
    );
  },

  /** GET /api/search?q=&project=&type=&scope=&literal=&machine= */
  search(params: SearchParams, signal?: AbortSignal): Promise<SearchResponse> {
    return request<SearchResponse>(
      `/search${qs({
        q: params.q,
        project: params.project,
        type: params.type,
        scope: params.scope,
        literal: params.literal ? 'true' : undefined,
        machine: params.machine,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics?groupBy=&from=&to=&timeZone= */
  analytics(params: AnalyticsParams, signal?: AbortSignal): Promise<AnalyticsResponse> {
    return request<AnalyticsResponse>(
      `/analytics${qs({
        groupBy: params.groupBy,
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/activity?from=&to=&timeZone=&today= */
  analyticsActivity(
    params: { from?: string; to?: string; timeZone?: string; today: string },
    signal?: AbortSignal,
  ): Promise<ActivityResponse> {
    return request<ActivityResponse>(
      `/analytics/activity${qs({
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
        today: params.today,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/tools?kind=&project=&from=&to=&timeZone= */
  analyticsTools(
    params: { kind?: ToolUsageKind; project?: string; from?: string; to?: string; timeZone?: string },
    signal?: AbortSignal,
  ): Promise<ToolUsageResponse> {
    return request<ToolUsageResponse>(
      `/analytics/tools${qs({
        kind: params.kind,
        project: params.project,
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/agents?project=&from=&to=&timeZone= */
  analyticsAgents(
    params: { project?: string; from?: string; to?: string; timeZone?: string } = {},
    signal?: AbortSignal,
  ): Promise<AgentComparisonResponse> {
    return request<AgentComparisonResponse>(
      `/analytics/agents${qs({
        project: params.project,
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/digest?from=&to=&timeZone= */
  analyticsDigest(
    params: { from?: string; to?: string; timeZone?: string },
    signal?: AbortSignal,
  ): Promise<DigestResponse> {
    return request<DigestResponse>(
      `/analytics/digest${qs({
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/insights?agent=&from=&to=&timeZone= */
  analyticsInsights(
    params: { agent: string; from?: string; to?: string; timeZone?: string },
    signal?: AbortSignal,
  ): Promise<InsightsResponse> {
    return request<InsightsResponse>(
      `/analytics/insights${qs({
        agent: params.agent,
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
      })}`,
      { signal },
    );
  },

  /** GET /api/analytics/sessions?from=&to=&timeZone=&sort=&dir=&limit=&minResponses= */
  sessionEfficiency(
    params: SessionEfficiencyParams = {},
    signal?: AbortSignal,
  ): Promise<SessionEfficiencyResponse> {
    return request<SessionEfficiencyResponse>(
      `/analytics/sessions${qs({
        project: params.project,
        from: params.from,
        to: params.to,
        timeZone: params.timeZone,
        sort: params.sort,
        dir: params.dir,
        limit: params.limit,
        minResponses: params.minResponses,
      })}`,
      { signal },
    );
  },

  /** GET /api/live?windowMin= — sessions written to within the window, with an inferred state. */
  live(windowMin: number, signal?: AbortSignal, etag?: string): Promise<LiveResult> {
    return requestWithHeaders<LiveResponse>(`/live${qs({ windowMin })}`, {
      signal,
      headers: etag ? { 'If-None-Match': etag } : undefined,
      allowNotModified: true,
    }).then(({ data, headers }) =>
      data ? { data, etag: headers.get('ETag') ?? undefined } : { data: null, etag },
    );
  },

  /** GET /api/live/:sessionId — one session's agents and the messages between them (404 when unknown). */
  liveSession(
    id: string,
    windowMin: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<LiveSessionResult> {
    return requestWithHeaders<LiveSessionDetail>(`/live/${encodeURIComponent(id)}${qs({ windowMin })}`, {
      signal,
      headers: etag ? { 'If-None-Match': etag } : undefined,
      allowNotModified: true,
    }).then(({ data, headers }) =>
      data ? { data, etag: headers.get('ETag') ?? undefined } : { data: null, etag },
    );
  },

  /** GET /api/live/count?windowMin= — stat-only count for the nav badge. */
  liveCount(windowMin: number, signal?: AbortSignal): Promise<LiveCountResponse> {
    return request<LiveCountResponse>(`/live/count${qs({ windowMin })}`, { signal });
  },

  /** GET /api/sources */
  sources(signal?: AbortSignal): Promise<SourcesResponse> {
    return request<SourcesResponse>('/sources', { signal });
  },

  /** GET /api/memory */
  memory(signal?: AbortSignal): Promise<MemoryResponse> {
    return request<MemoryResponse>('/memory', { signal });
  },

  /** GET /api/skills */
  skills(signal?: AbortSignal): Promise<SkillsResponse> {
    return request<SkillsResponse>('/skills', { signal });
  },

  /** GET /api/subagents */
  subagents(signal?: AbortSignal): Promise<SubagentsResponse> {
    return request<SubagentsResponse>('/subagents', { signal });
  },

  /** GET /api/extensions */
  extensions(signal?: AbortSignal): Promise<ExtensionsResponse> {
    return request<ExtensionsResponse>('/extensions', { signal });
  },

  /** GET /api/projects/:id/memory */
  projectMemory(projectId: string, signal?: AbortSignal): Promise<ProjectMemoryResponse> {
    return request<ProjectMemoryResponse>(
      `/projects/${encodeURIComponent(projectId)}/memory`,
      { signal },
    );
  },

  /** PUT /api/project-links — group a remote project under a local one, or keep it apart (`localCwd: null`). */
  setProjectLink(req: ProjectLinkRequest, signal?: AbortSignal): Promise<ProjectLinkResponse> {
    return request<ProjectLinkResponse>('/project-links', { method: 'PUT', body: req, signal });
  },

  /** DELETE /api/project-links?machineId=&remoteCwd= — back to automatic matching. */
  clearProjectLink(machineId: string, remoteCwd: string, signal?: AbortSignal): Promise<ProjectLinkResponse> {
    return request<ProjectLinkResponse>(`/project-links${qs({ machineId, remoteCwd })}`, {
      method: 'DELETE',
      signal,
    });
  },

  /** POST /api/reindex */
  reindex(signal?: AbortSignal): Promise<ReindexResponse> {
    return request<ReindexResponse>('/reindex', { method: 'POST', body: {}, signal });
  },

  /** GET /api/settings */
  getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
    return request<SettingsResponse>('/settings', { signal });
  },

  /** PUT /api/settings */
  updateSettings(
    set: SettingsUpdateRequest['set'],
    signal?: AbortSignal,
  ): Promise<SettingsUpdateResponse> {
    return request<SettingsUpdateResponse>('/settings', { method: 'PUT', body: { set }, signal });
  },

  /** POST /api/indexer/stop — pause auto-indexing (the index stays queryable). */
  indexerStop(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/stop', { method: 'POST', body: {}, signal });
  },

  /** POST /api/indexer/start — resume auto-indexing + kick a pass. */
  indexerStart(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/start', { method: 'POST', body: {}, signal });
  },

  /** POST /api/indexer/restart — fresh pass now, poller re-armed. */
  indexerRestart(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/restart', { method: 'POST', body: {}, signal });
  },

  /** POST /api/index/rebuild — discard the index and rebuild from sources. */
  rebuildIndex(signal?: AbortSignal): Promise<RebuildStartedResponse> {
    return request<RebuildStartedResponse>('/index/rebuild', { method: 'POST', body: {}, signal });
  },

  /** POST /api/pricing/refresh — sync rates from LiteLLM now. */
  refreshPricing(signal?: AbortSignal): Promise<PricingRefreshResponse> {
    return request<PricingRefreshResponse>('/pricing/refresh', { method: 'POST', body: {}, signal });
  },

  /** GET /api/system — version / update / uptime statics. */
  systemInfo(signal?: AbortSignal): Promise<SystemInfoResponse> {
    return request<SystemInfoResponse>('/system', { signal });
  },

  /** POST /api/system/update-check — bypass the daily cache and check now. */
  refreshUpdateCheck(signal?: AbortSignal): Promise<SystemInfoResponse> {
    return request<SystemInfoResponse>('/system/update-check', { method: 'POST', signal });
  },

  /** GET /api/sync — sync setup and status; secrets appear only as booleans. */
  getSync(signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync', { signal });
  },

  /** POST /api/sync/push — 202; the outcome lands in the status. */
  syncPush(signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    return request<SyncRunStartedResponse>('/sync/push', { method: 'POST', body: {}, signal });
  },

  /** POST /api/sync/pull — 202; the outcome lands in the status. */
  syncPull(signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    return request<SyncRunStartedResponse>('/sync/pull', { method: 'POST', body: {}, signal });
  },

  /** PUT /api/sync/credentials — save the S3 secret, or clear it with `null`. */
  setSyncCredentials(req: SyncCredentialsRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/credentials', { method: 'PUT', body: req, signal });
  },

  /** POST /api/sync/passphrase — open the bucket, or initialise it with `create`. */
  setupSyncPassphrase(req: SyncPassphraseRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/passphrase', { method: 'POST', body: req, signal });
  },

  /** PUT /api/sync/projects — replace the projects this machine uploads. */
  setSyncProjects(req: SyncProjectsRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/projects', { method: 'PUT', body: req, signal });
  },

  /** POST /api/sync/machines/:id/forget — stop pulling a machine and drop its mirror. */
  forgetSyncMachine(id: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`/sync/machines/${encodeURIComponent(id)}/forget`, {
      method: 'POST',
      body: {},
      signal,
    });
  },

  /** DELETE /api/sync/machines/:id/forget — pull a forgotten machine again. */
  unforgetSyncMachine(id: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`/sync/machines/${encodeURIComponent(id)}/forget`, {
      method: 'DELETE',
      signal,
    });
  },

  /** POST /api/sync/mirror/delete — remove every downloaded machine. */
  deleteSyncMirror(signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/mirror/delete', { method: 'POST', body: {}, signal });
  },

  /** POST /api/sync/uploads/purge — switch every project off and delete this machine's uploads. */
  purgeSyncUploads(signal?: AbortSignal): Promise<SyncPurgeResponse> {
    return request<SyncPurgeResponse>('/sync/uploads/purge', { method: 'POST', body: {}, signal });
  },
};
