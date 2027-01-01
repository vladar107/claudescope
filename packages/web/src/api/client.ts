import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import type {
  ActivityQuery,
  ActivityResponse,
  AgentComparisonResponse,
  AnalyticsQuery,
  AnalyticsResponse,
  AnalyticsScopeQuery,
  CorrectionsResponse,
  DigestQuery,
  DigestResponse,
  ExtensionsResponse,
  HealthResponse,
  IndexerStatus,
  InsightsQuery,
  InsightsResponse,
  KeptResponse,
  LiveCountResponse,
  LiveResponse,
  LiveSessionDetail,
  MachinesResponse,
  MemoryResponse,
  PricingRefreshResponse,
  ProjectLinkRequest,
  ProjectLinkResponse,
  ProjectMemoryResponse,
  ProjectsResponse,
  RebuildStartedResponse,
  ReindexResponse,
  SearchQuery,
  SearchResponse,
  SessionDetailQuery,
  SessionDetailResponse,
  SessionEfficiencyQuery,
  SessionEfficiencyResponse,
  SessionFingerprintResponse,
  SessionMeta,
  SessionPageResponse,
  SessionsQuery,
  SessionsResponse,
  SettingsResponse,
  SettingsUpdateRequest,
  SettingsUpdateResponse,
  SkillsResponse,
  SourcesResponse,
  SubagentThreadsQuery,
  SubagentThreadsResponse,
  SubagentsResponse,
  SyncCredentialsRequest,
  SyncPassphraseRequest,
  SyncProjectRequest,
  SyncPurgeResponse,
  SyncResponse,
  SyncRunStartedResponse,
  SyncStorageCreatedResponse,
  SyncStorageRemoveRequest,
  SyncStorageRequest,
  SystemInfoResponse,
  ToolUsageQuery,
  ToolUsageResponse,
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

// Sends every field it is given, so a new query field needs no edit here.
function qs(params: object): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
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

function syncStoragePath(id: string): string {
  return `/sync/storages/${encodeURIComponent(id)}`;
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

export const api = {
  health(signal?: AbortSignal): Promise<HealthResponse> {
    return request<HealthResponse>('/health', { signal });
  },

  listProjects(signal?: AbortSignal): Promise<ProjectsResponse> {
    return request<ProjectsResponse>('/projects', { signal });
  },

  async listSessions(
    params: SessionsQuery = {},
    signal?: AbortSignal,
  ): Promise<ListSessionsResult> {
    const { data, headers } = await requestWithHeaders<SessionsResponse>(
      `/sessions${qs(params)}`,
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
    return request<SessionDetailResponse>(`/sessions/${encodeURIComponent(id)}?images=url`, { signal });
  },

  /** The session with its subagent runs summarized, without the turns that `settled` names. */
  getSessionPage(id: string, params: Pick<SessionDetailQuery, 'settled'>, signal?: AbortSignal): Promise<SessionPageResponse> {
    const query = qs({ images: 'url', subagents: 'summary', ...params });
    return request<SessionPageResponse>(`/sessions/${encodeURIComponent(id)}${query}`, { signal });
  },

  getSubagentThreads(
    id: string,
    params: SubagentThreadsQuery,
    signal?: AbortSignal,
  ): Promise<SubagentThreadsResponse> {
    return request<SubagentThreadsResponse>(`/sessions/${encodeURIComponent(id)}/subagents${qs(params)}`, { signal });
  },

  sessionFingerprint(id: string, signal?: AbortSignal): Promise<SessionFingerprintResponse> {
    return request<SessionFingerprintResponse>(
      `/sessions/${encodeURIComponent(id)}/fingerprint`,
      { signal },
    );
  },

  search(params: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
    return request<SearchResponse>(
      `/search${qs(params)}`,
      { signal },
    );
  },

  analytics(params: AnalyticsQuery, signal?: AbortSignal): Promise<AnalyticsResponse> {
    return request<AnalyticsResponse>(
      `/analytics${qs(params)}`,
      { signal },
    );
  },

  analyticsActivity(
    params: ActivityQuery,
    signal?: AbortSignal,
  ): Promise<ActivityResponse> {
    return request<ActivityResponse>(
      `/analytics/activity${qs(params)}`,
      { signal },
    );
  },

  analyticsTools(
    params: ToolUsageQuery,
    signal?: AbortSignal,
  ): Promise<ToolUsageResponse> {
    return request<ToolUsageResponse>(
      `/analytics/tools${qs(params)}`,
      { signal },
    );
  },

  analyticsAgents(
    params: AnalyticsScopeQuery = {},
    signal?: AbortSignal,
  ): Promise<AgentComparisonResponse> {
    return request<AgentComparisonResponse>(
      `/analytics/agents${qs(params)}`,
      { signal },
    );
  },

  analyticsDigest(
    params: DigestQuery,
    signal?: AbortSignal,
  ): Promise<DigestResponse> {
    return request<DigestResponse>(
      `/analytics/digest${qs(params)}`,
      { signal },
    );
  },

  analyticsCorrections(
    params: InsightsQuery,
    signal?: AbortSignal,
  ): Promise<CorrectionsResponse> {
    return request<CorrectionsResponse>(
      `/analytics/corrections${qs(params)}`,
      { signal },
    );
  },

  analyticsInsights(
    params: InsightsQuery,
    signal?: AbortSignal,
  ): Promise<InsightsResponse> {
    return request<InsightsResponse>(
      `/analytics/insights${qs(params)}`,
      { signal },
    );
  },

  sessionEfficiency(
    params: SessionEfficiencyQuery = {},
    signal?: AbortSignal,
  ): Promise<SessionEfficiencyResponse> {
    return request<SessionEfficiencyResponse>(
      `/analytics/sessions${qs(params)}`,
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

  syncPush(storage?: string, signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    const path = storage === undefined ? '/sync/push' : `${syncStoragePath(storage)}/push`;
    return request<SyncRunStartedResponse>(path, { method: 'POST', body: {}, signal });
  },

  syncPull(storage?: string, signal?: AbortSignal): Promise<SyncRunStartedResponse> {
    const path = storage === undefined ? '/sync/pull' : `${syncStoragePath(storage)}/pull`;
    return request<SyncRunStartedResponse>(path, { method: 'POST', body: {}, signal });
  },

  createSyncStorage(req: SyncStorageRequest, signal?: AbortSignal): Promise<SyncStorageCreatedResponse> {
    return request<SyncStorageCreatedResponse>('/sync/storages', { method: 'POST', body: req, signal });
  },

  updateSyncStorage(id: string, req: SyncStorageRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(syncStoragePath(id), { method: 'PUT', body: req, signal });
  },

  removeSyncStorage(id: string, req: SyncStorageRemoveRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(syncStoragePath(id), { method: 'DELETE', body: req, signal });
  },

  setSyncCredentials(id: string, req: SyncCredentialsRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`${syncStoragePath(id)}/credentials`, { method: 'PUT', body: req, signal });
  },

  setupSyncPassphrase(id: string, req: SyncPassphraseRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`${syncStoragePath(id)}/passphrase`, { method: 'POST', body: req, signal });
  },

  setSyncProject(req: SyncProjectRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>('/sync/projects', { method: 'PUT', body: req, signal });
  },

  forgetSyncMachine(id: string, machineId: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`${syncStoragePath(id)}/machines/${encodeURIComponent(machineId)}/forget`, {
      method: 'POST',
      body: {},
      signal,
    });
  },

  unforgetSyncMachine(id: string, machineId: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`${syncStoragePath(id)}/machines/${encodeURIComponent(machineId)}/forget`, {
      method: 'DELETE',
      signal,
    });
  },

  getKept(signal?: AbortSignal): Promise<KeptResponse> {
    return request<KeptResponse>('/kept', { signal });
  },

  deleteAllKept(signal?: AbortSignal): Promise<KeptResponse> {
    return request<KeptResponse>('/kept', { method: 'DELETE', signal });
  },

  deleteKeptSession(id: string, signal?: AbortSignal): Promise<KeptResponse> {
    return request<KeptResponse>(`/kept/sessions/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
  },

  deleteSyncMirror(id: string, signal?: AbortSignal): Promise<SyncResponse> {
    return request<SyncResponse>(`${syncStoragePath(id)}/mirror/delete`, { method: 'POST', body: {}, signal });
  },

  purgeSyncUploads(id: string, signal?: AbortSignal): Promise<SyncPurgeResponse> {
    return request<SyncPurgeResponse>(`${syncStoragePath(id)}/uploads/purge`, {
      method: 'POST',
      body: {},
      signal,
    });
  },
};
