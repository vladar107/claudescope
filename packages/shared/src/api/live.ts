import type { AgentUsageGranularity } from './analytics.js';
import type { SessionMeta } from './sessions.js';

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
