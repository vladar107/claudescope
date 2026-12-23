import type { ModelId } from '../events.js';
import type { SubagentRun, ThreadItem } from '../thread.js';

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
  images?: 'url';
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
