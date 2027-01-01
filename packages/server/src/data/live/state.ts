import type {
  LiveCompaction,
  LiveMinuteCount,
  LiveOpenTool,
  LiveRun,
  LiveState,
  SubagentRun,
  ThreadItem,
} from '@claudescope/shared';
import type { InterAgentSignals } from '../../connectors/types.js';
import {
  hasCompactionSignal,
  hasInterruptSignal,
  hasLiveStateSignal,
  hasSessionEndSignal,
  hasToolErrorSignal,
  INTERRUPT_PREFIX,
} from '../agents/capabilities.js';
import { SUBAGENT_TOOL_NAMES } from '../sessions/parser.js';
import { isSyntheticTurn } from '../sessions/title.js';

export interface LiveStateInput {
  connectorId: string;
  thread: ThreadItem[];
  runs: SubagentRun[];
  signals?: InterAgentSignals;
  nowMs: number;
  windowMs: number;
  endedAt?: string;
  full?: boolean;
}

export interface LiveStateResult {
  state: LiveState;
  stateSinceMs?: number;
  openTool?: LiveOpenTool;
  subagents: { running: number; done: number };
  lastText?: string;
  runs: LiveRun[];
  toolErrors?: number;
  activity: LiveMinuteCount[];
  compactions?: LiveCompaction[];
}

export const ACTIVITY_KEEP_MS = 60 * 60_000;
export const ACTIVITY_WINDOW_MS = 30 * 60_000;

function activityOf(threads: ThreadItem[][], nowMs: number): LiveMinuteCount[] {
  const floor = nowMs - ACTIVITY_KEEP_MS;
  const buckets = new Map<number, number>();
  for (const thread of threads) {
    for (const item of thread) {
      const ms = parseMs(item.timestamp);
      if (ms === undefined || ms < floor || ms > nowMs) continue;
      const minute = Math.floor(ms / 60_000);
      buckets.set(minute, (buckets.get(minute) ?? 0) + 1);
    }
  }
  return [...buckets].map(([minute, count]) => ({ minute, count })).sort((a, b) => a.minute - b.minute);
}

export function trimMinutes<T extends { minute: number }>(buckets: T[], nowMs: number, windowMs: number): T[] {
  const floor = Math.floor((nowMs - windowMs) / 60_000);
  return buckets.filter((b) => b.minute >= floor);
}

function compactionsOf(thread: ThreadItem[]): LiveCompaction[] {
  const out: LiveCompaction[] = [];
  for (const item of thread) {
    if (!item.compaction) continue;
    const at = parseMs(item.timestamp);
    out.push({
      ...(at !== undefined ? { at } : {}),
      ...(item.compaction.preTokens !== undefined ? { preTokens: item.compaction.preTokens } : {}),
    });
  }
  return out;
}

const RUN_QUIET_MS = 90_000;

const INPUT_STRING_CAP = 200;
const LAST_TEXT_CAP = 200;
const FULL_TEXT_CAP = 4000;
const INPUT_DEPTH_CAP = 4;

const capText = (text: string, cap: number): string => (text.length > cap ? `${text.slice(0, cap)}…` : text);

function capInput(value: unknown, cap: number, depth = 0): unknown {
  if (typeof value === 'string') return capText(value, cap);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= INPUT_DEPTH_CAP) return '…';
  if (Array.isArray(value)) return value.map((v) => capInput(v, cap, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, capInput(v, cap, depth + 1)]),
  );
}

function parseMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

function itemText(item: ThreadItem): string {
  return item.blocks
    .map((b) => (b.kind === 'text' ? b.text : ''))
    .join('')
    .trim();
}

function isLocalCommandTurn(text: string): boolean {
  if (/^<(task-notification|system-reminder)>/i.test(text)) return false;
  return isSyntheticTurn(text);
}

function lastAssistantText(thread: ThreadItem[], full: boolean): string | undefined {
  for (let i = thread.length - 1; i >= 0; i--) {
    const item = thread[i]!;
    if (item.role !== 'assistant') continue;
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const block = item.blocks[j]!;
      if (block.kind !== 'text') continue;
      const text = full ? block.text.trim() : block.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      return capText(text, full ? FULL_TEXT_CAP : LAST_TEXT_CAP);
    }
  }
  return undefined;
}

function countToolErrors(thread: ThreadItem[]): number {
  let n = 0;
  for (const item of thread) {
    for (const block of item.blocks) if (block.kind === 'tool' && block.result?.isError) n++;
  }
  return n;
}

interface Tail {
  state: LiveState;
  openTool?: LiveOpenTool;
}

function tailOf(connectorId: string, thread: ThreadItem[], inputCap: number): Tail {
  const last = thread[thread.length - 1];
  if (!last) return { state: 'unknown' };

  let lastUser = -1;
  for (let i = thread.length - 1; i >= 0; i--) {
    if (thread[i]!.role === 'user') {
      lastUser = i;
      break;
    }
  }
  const lastBlock = last.blocks[last.blocks.length - 1];
  if (last.role === 'assistant' && lastBlock?.kind === 'text') return { state: 'idle' };

  for (let i = thread.length - 1; i > lastUser; i--) {
    const item = thread[i]!;
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const block = item.blocks[j]!;
      if (block.kind !== 'tool' || block.result) continue;
      const sinceMs = parseMs(item.timestamp) ?? parseMs(last.timestamp);
      return {
        state: 'tool',
        openTool: {
          name: block.name,
          input: capInput(block.input, inputCap),
          ...(sinceMs !== undefined ? { sinceMs } : {}),
        },
      };
    }
  }

  if (last.role === 'user') {
    const text = itemText(last);
    if (hasInterruptSignal(connectorId) && text.startsWith(INTERRUPT_PREFIX)) {
      return { state: 'idle' };
    }
    if (isLocalCommandTurn(text)) return { state: 'idle' };
    return { state: 'working' };
  }
  const tailBlock = last.blocks[last.blocks.length - 1];
  return { state: tailBlock?.kind === 'text' ? 'idle' : 'working' };
}

function runTail(input: LiveStateInput, thread: ThreadItem[], inputCap: number): Tail {
  const tail = tailOf(input.connectorId, thread, inputCap);
  const block = thread[thread.length - 1]?.blocks.at(-1);
  const delivered = tail.state === 'working' && block?.kind === 'tool' && input.signals?.handBack?.(block);
  return delivered ? { state: 'idle' } : tail;
}

export function deriveLiveState(input: LiveStateInput): LiveStateResult {
  const { connectorId, thread, runs, nowMs, windowMs, endedAt, full = false } = input;
  const inputCap = full ? FULL_TEXT_CAP : INPUT_STRING_CAP;

  const liveRuns: LiveRun[] = runs.map((run) => {
    const lastMs = parseMs(run.thread[run.thread.length - 1]?.timestamp);
    const age = lastMs === undefined ? Infinity : nowMs - lastMs;
    const tail = runTail(input, run.thread, inputCap);
    const active =
      age <= windowMs && (tail.state === 'tool' || (tail.state === 'working' && age <= RUN_QUIET_MS));
    return {
      agentId: run.agentId,
      agentType: run.agentType,
      description: run.description,
      active,
      state: tail.state,
      ...(tail.openTool ? { openTool: tail.openTool } : {}),
      ...(lastMs !== undefined ? { lastItemMs: lastMs } : {}),
      ...(run.parentAgentId ? { parentAgentId: run.parentAgentId } : {}),
    };
  });
  liveRuns.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastItemMs ?? 0) - (a.lastItemMs ?? 0));
  const running = liveRuns.filter((r) => r.active).length;
  const subagents = { running, done: liveRuns.length - running };
  const lastText = lastAssistantText(thread, full);
  const extras = {
    runs: liveRuns,
    ...(lastText !== undefined ? { lastText } : {}),
    ...(hasToolErrorSignal(connectorId) ? { toolErrors: countToolErrors(thread) } : {}),
    activity: activityOf([thread, ...runs.map((r) => r.thread)], nowMs),
    ...(hasCompactionSignal(connectorId) ? { compactions: compactionsOf(thread) } : {}),
  };

  const stateSinceMs = parseMs(thread[thread.length - 1]?.timestamp);
  const since = stateSinceMs !== undefined ? { stateSinceMs } : {};

  if (!hasLiveStateSignal(connectorId)) return { state: 'unknown', ...since, subagents, ...extras };

  const endedMs = hasSessionEndSignal(connectorId) ? parseMs(endedAt) : undefined;
  if (endedMs !== undefined && (stateSinceMs === undefined || stateSinceMs <= endedMs)) {
    return { state: 'ended', ...since, subagents, ...extras };
  }

  const tail = tailOf(connectorId, thread, inputCap);
  const openIsSpawn = tail.openTool !== undefined && SUBAGENT_TOOL_NAMES.has(tail.openTool.name);
  const overridden =
    running > 0 && tail.state !== 'unknown' && (tail.state !== 'tool' || openIsSpawn);
  if (overridden) return { state: 'subagents', ...since, subagents, ...extras };
  return {
    state: tail.state,
    ...since,
    ...(tail.openTool ? { openTool: tail.openTool } : {}),
    subagents,
    ...extras,
  };
}
