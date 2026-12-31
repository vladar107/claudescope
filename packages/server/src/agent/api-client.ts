import type {
  AnalyticsQuery,
  AnalyticsResponse,
  CorrectionsResponse,
  DigestQuery,
  DigestResponse,
  HealthResponse,
  InsightsQuery,
  InsightsResponse,
  LiveQuery,
  LiveResponse,
  MachinesResponse,
  MemoryResponse,
  ProjectMemoryResponse,
  ProjectsResponse,
  SearchQuery,
  SearchResponse,
  SessionDetailQuery,
  SessionDetailResponse,
  SessionMeta,
  SessionsQuery,
  ToolUsageQuery,
  ToolUsageResponse,
} from '@claudescope/shared';

type Params = Record<string, string | number | boolean | undefined>;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class ApiClient {
  constructor(readonly baseUrl: string) {}

  private async get<T>(path: string, params?: Params): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new ApiError(`GET ${path} → ${res.status} ${res.statusText}`, res.status);
    return (await res.json()) as T;
  }

  health(): Promise<HealthResponse> {
    return this.get('/api/health');
  }

  projects(): Promise<ProjectsResponse> {
    return this.get('/api/projects');
  }

  machines(): Promise<MachinesResponse> {
    return this.get('/api/machines');
  }

  sessions(q: SessionsQuery = {}): Promise<SessionMeta[]> {
    return this.get('/api/sessions', q as Params);
  }

  session(id: string, q: SessionDetailQuery = {}): Promise<SessionDetailResponse> {
    return this.get(`/api/sessions/${encodeURIComponent(id)}`, q as Params);
  }

  search(q: SearchQuery): Promise<SearchResponse> {
    return this.get('/api/search', q as unknown as Params);
  }

  memory(): Promise<MemoryResponse> {
    return this.get('/api/memory');
  }

  projectMemory(projectId: string): Promise<ProjectMemoryResponse> {
    return this.get(`/api/projects/${encodeURIComponent(projectId)}/memory`);
  }

  analytics(q: AnalyticsQuery): Promise<AnalyticsResponse> {
    return this.get('/api/analytics', q as unknown as Params);
  }

  digest(q: DigestQuery = {}): Promise<DigestResponse> {
    return this.get('/api/analytics/digest', q as unknown as Params);
  }

  toolUsage(q: ToolUsageQuery): Promise<ToolUsageResponse> {
    return this.get('/api/analytics/tools', q as unknown as Params);
  }

  corrections(q: InsightsQuery): Promise<CorrectionsResponse> {
    return this.get('/api/analytics/corrections', q as unknown as Params);
  }

  insights(q: InsightsQuery): Promise<InsightsResponse> {
    return this.get('/api/analytics/insights', q as unknown as Params);
  }

  live(q: LiveQuery = {}): Promise<LiveResponse> {
    return this.get('/api/live', q as Params);
  }
}
