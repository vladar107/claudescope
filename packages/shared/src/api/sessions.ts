import type { ModelId } from '../events.js';
import type { SecretKind } from '../secrets.js';
import type { SubagentRun, ThreadItem } from '../thread.js';

/** Where in a transcript a secret is. `other` is a record that no message shows, such as an attachment. */
export type SecretPlace = 'user' | 'assistant' | 'tool_input' | 'tool_output' | 'other';

export interface SessionSecret {
  kind: SecretKind;
  masked: string;
  place: SecretPlace;
  /** The transcript row that holds it. */
  uuid?: string;
}

export interface SessionSecretScan {
  found: number;
  /** A file of the session is not scanned with the current patterns, so there can be more. */
  notScanned?: true;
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
  /** The agent has deleted the transcript, and this machine still has it. */
  kept?: true;
  /** In the session list and on the session page only. There, a session without it is scanned and holds no known secret. */
  secrets?: SessionSecretScan;
}

export interface SearchMatch {
  messageUuid: string;
  role: string;
  snippet: string;
  score: number;
}

/** A session, with its best matching message. */
export interface SearchResult extends SearchMatch {
  sessionId: string;
  projectId: string;
  title: string;
  /** All matching messages of the session. */
  matchCount: number;
  /** The next best ones, only the first few. */
  moreMatches: SearchMatch[];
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
  subagents?: 'summary';
  /** With `subagents=summary`: the `settled` of an earlier answer. Turns it names are left out while
   *  they are still the same, and the answer's `window` then starts after them. */
  settled?: string;
}

/** Runs to read: `ids`, joined by commas, or the run that holds `turn`. Every run without either.
 *  Images are always links. */
export interface SubagentThreadsQuery {
  ids?: string;
  turn?: string;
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
  secrets?: SessionSecret[];
  resume?: ResumeInfo;
  window?: SessionWindow;
}

/** A subagent run without its thread. */
export interface SubagentSummary extends Omit<SubagentRun, 'thread'> {
  startedAt?: string;
  /** Paths of the files the run edited. */
  editedFiles?: string[];
  /** Differs once the run's thread has changed. */
  version: string;
}

/** The answer with `subagents=summary`. A window does not limit the runs. */
export interface SessionPageResponse extends Omit<SessionDetailResponse, 'subagents'> {
  subagents: SubagentSummary[];
  /** Stands for the main thread without its last turns. */
  settled: string;
}

export interface SubagentThread {
  agentId: string;
  version: string;
  thread: ThreadItem[];
}

export interface SubagentThreadsResponse {
  runs: SubagentThread[];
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
