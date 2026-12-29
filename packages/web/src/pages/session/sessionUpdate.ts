import type { SessionPageResponse, SubagentSummary } from '@claudescope/shared';

// The page renders the subagents again when they are other objects.
function keepUnchanged(prev: SubagentSummary[], next: SubagentSummary[]): SubagentSummary[] {
  const known = new Map(prev.map((run) => [run.agentId, run]));
  const merged = next.map((run) => {
    const old = known.get(run.agentId);
    return old && JSON.stringify(old) === JSON.stringify(run) ? old : run;
  });
  return merged.length === prev.length && merged.every((run, i) => run === prev[i]) ? prev : merged;
}

/** Puts the answer to a request with `settled: prev.settled` behind the turns it left out. */
export function mergeUpdate(prev: SessionPageResponse, update: SessionPageResponse): SessionPageResponse {
  const { window, ...next } = update;
  const thread = window ? [...prev.thread.slice(0, window.offset), ...next.thread] : next.thread;
  return { ...next, thread, subagents: keepUnchanged(prev.subagents, next.subagents) };
}
