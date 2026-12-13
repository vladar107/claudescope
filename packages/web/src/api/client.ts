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
  allowNotModified?: boolean;
}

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

export interface ListSessionsResult {
  rows: SessionMeta[];
  total: number;
}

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
  literal?: boolean;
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
  health(signal?: AbortSignal): Promise<HealthResponse> {
    return request<HealthResponse>('/health', { signal });
  },

  listProjects(signal?: AbortSignal): Promise<ProjectsResponse> {
    return request<ProjectsResponse>('/projects', { signal });
  },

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
    const raw = headers.get(SESSIONS_TOTAL_HEADER);
    const total = raw && raw.trim() ? Number(raw) : Number.NaN;
    return { rows: data, total: Number.isFinite(total) ? total : data.length };
  },

  listMachines(signal?: AbortSignal): Promise<MachinesResponse> {
    return request<MachinesResponse>('/machines', { signal });
  },

  getSession(id: string, signal?: AbortSignal): Promise<SessionDetailResponse> {
    return request<SessionDetailResponse>(`/sessions/${encodeURIComponent(id)}`, { signal });
  },

  sessionFingerprint(id: string, signal?: AbortSignal): Promise<SessionFingerprintResponse> {
    return request<SessionFingerprintResponse>(
      `/sessions/${encodeURIComponent(id)}/fingerprint`,
      { signal },
    );
  },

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

  live(windowMin: number, signal?: AbortSignal, etag?: string): Promise<LiveResult> {
    return requestWithHeaders<LiveResponse>(`/live${qs({ windowMin })}`, {
      signal,
      headers: etag ? { 'If-None-Match': etag } : undefined,
      allowNotModified: true,
    }).then(({ data, headers }) =>
      data ? { data, etag: headers.get('ETag') ?? undefined } : { data: null, etag },
    );
  },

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

  liveCount(windowMin: number, signal?: AbortSignal): Promise<LiveCountResponse> {
    return request<LiveCountResponse>(`/live/count${qs({ windowMin })}`, { signal });
  },

  sources(signal?: AbortSignal): Promise<SourcesResponse> {
    return request<SourcesResponse>('/sources', { signal });
  },

  memory(signal?: AbortSignal): Promise<MemoryResponse> {
    return request<MemoryResponse>('/memory', { signal });
  },

  skills(signal?: AbortSignal): Promise<SkillsResponse> {
    return request<SkillsResponse>('/skills', { signal });
  },

  subagents(signal?: AbortSignal): Promise<SubagentsResponse> {
    return request<SubagentsResponse>('/subagents', { signal });
  },

  extensions(signal?: AbortSignal): Promise<ExtensionsResponse> {
    return request<ExtensionsResponse>('/extensions', { signal });
  },

  projectMemory(projectId: string, signal?: AbortSignal): Promise<ProjectMemoryResponse> {
    return request<ProjectMemoryResponse>(
      `/projects/${encodeURIComponent(projectId)}/memory`,
      { signal },
    );
  },

  setProjectLink(req: ProjectLinkRequest, signal?: AbortSignal): Promise<ProjectLinkResponse> {
    return request<ProjectLinkResponse>('/project-links', { method: 'PUT', body: req, signal });
  },

  clearProjectLink(machineId: string, remoteCwd: string, signal?: AbortSignal): Promise<ProjectLinkResponse> {
    return request<ProjectLinkResponse>(`/project-links${qs({ machineId, remoteCwd })}`, {
      method: 'DELETE',
      signal,
    });
  },

  reindex(signal?: AbortSignal): Promise<ReindexResponse> {
    return request<ReindexResponse>('/reindex', { method: 'POST', body: {}, signal });
  },

  getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
    return request<SettingsResponse>('/settings', { signal });
  },

  updateSettings(
    set: SettingsUpdateRequest['set'],
    signal?: AbortSignal,
  ): Promise<SettingsUpdateResponse> {
    return request<SettingsUpdateResponse>('/settings', { method: 'PUT', body: { set }, signal });
  },

  indexerStop(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/stop', { method: 'POST', body: {}, signal });
  },

  indexerStart(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/start', { method: 'POST', body: {}, signal });
  },

  indexerRestart(signal?: AbortSignal): Promise<IndexerStatus> {
    return request<IndexerStatus>('/indexer/restart', { method: 'POST', body: {}, signal });
  },

  rebuildIndex(signal?: AbortSignal): Promise<RebuildStartedResponse> {
    return request<RebuildStartedResponse>('/index/rebuild', { method: 'POST', body: {}, signal });
  },

  refreshPricing(signal?: AbortSignal): Promise<PricingRefreshResponse> {
    return request<PricingRefreshResponse>('/pricing/refresh', { method: 'POST', body: {}, signal });
  },

  systemInfo(signal?: AbortSignal): Promise<SystemInfoResponse> {
    return request<SystemInfoResponse>('/system', { signal });
  },

  refreshUpdateCheck(signal?: AbortSignal): Promise<SystemInfoResponse> {
    return request<SystemInfoResponse>('/system/update-check', { method: 'POST', signal });
  },

  getSync(signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync', { signal });
  },

  syncPush(signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    return request<SyncRunStartedResponse>('/sync/push', { method: 'POST', body: {}, signal });
  },

  syncPull(signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    return request<SyncRunStartedResponse>('/sync/pull', { method: 'POST', body: {}, signal });
  },

  setSyncCredentials(req: SyncCredentialsRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/credentials', { method: 'PUT', body: req, signal });
  },

  setupSyncPassphrase(req: SyncPassphraseRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/passphrase', { method: 'POST', body: req, signal });
  },

  setSyncProjects(req: SyncProjectsRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/projects', { method: 'PUT', body: req, signal });
  },

  forgetSyncMachine(id: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`/sync/machines/${encodeURIComponent(id)}/forget`, {
      method: 'POST',
      body: {},
      signal,
    });
  },

  unforgetSyncMachine(id: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`/sync/machines/${encodeURIComponent(id)}/forget`, {
      method: 'DELETE',
      signal,
    });
  },

  deleteSyncMirror(signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/mirror/delete', { method: 'POST', body: {}, signal });
  },

  purgeSyncUploads(signal?: AbortSignal): Promise<SyncPurgeResponse> {
    return request<SyncPurgeResponse>('/sync/uploads/purge', { method: 'POST', body: {}, signal });
  },
};
