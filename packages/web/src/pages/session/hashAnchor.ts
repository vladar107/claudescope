import { findTurnIndex, type SubagentRun, type ThreadItem } from '@claudescope/shared';

const SUBAGENT_PREFIX = 'subagent-';

export interface HashAnchor {
  elementId: string;
  runId?: string;
}

export function resolveHash(hash: string, thread: ThreadItem[], subagents: SubagentRun[]): HashAnchor | null {
  if (!hash) return null;
  if (hash.startsWith(SUBAGENT_PREFIX)) return { elementId: hash, runId: hash.slice(SUBAGENT_PREFIX.length) };
  const turn = thread[findTurnIndex(thread, hash)];
  if (turn) return { elementId: turn.uuid };
  for (const run of subagents) {
    const inner = run.thread[findTurnIndex(run.thread, hash)];
    if (inner) return { elementId: inner.uuid, runId: run.agentId };
  }
  return { elementId: hash };
}
