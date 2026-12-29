import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SubagentSummary, SubagentThread, ThreadItem } from '@claudescope/shared';
import { api } from '../../api/client.js';

// Node refuses a request with more than 16 KB of headers. For a longer list every run is loaded.
const MAX_IDS_CHARS = 8000;

export interface SubagentThreads {
  threads: ReadonlyMap<string, ThreadItem[]>;
  errors: ReadonlyMap<string, unknown>;
  /** Loads these runs, and loads them again whenever they change, until the returned function is called. */
  hold: (agentIds: readonly string[]) => () => void;
  retry: (agentIds: readonly string[]) => void;
  /** Loads the run that holds a turn. */
  findTurn: (uuid: string) => void;
  /** The last turn that `findTurn` has finished looking for. */
  searchedTurn: string | null;
}

export const SubagentThreadsContext = createContext<SubagentThreads>({
  threads: new Map(),
  errors: new Map(),
  hold: () => () => {},
  retry: () => {},
  findTurn: () => {},
  searchedTurn: null,
});

function without<T>(map: ReadonlyMap<string, T>, ids: readonly string[]): ReadonlyMap<string, T> {
  if (!ids.some((id) => map.has(id))) return map;
  const rest = new Map(map);
  for (const id of ids) rest.delete(id);
  return rest;
}

export function useSubagentThreads(sessionId: string, subagents: SubagentSummary[]): SubagentThreads {
  const [held, setHeld] = useState<ReadonlySet<readonly string[]>>(new Set());
  const [loaded, setLoaded] = useState<ReadonlyMap<string, SubagentThread>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, unknown>>(new Map());
  const [searchedTurn, setSearchedTurn] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The version that each run was last requested for. It can differ from the one that arrived.
  const requested = useRef(new Map<string, string>());
  const requests = useRef(0);
  const arrivedFrom = useRef(new Map<string, number>());
  const page = useRef(new AbortController());

  useEffect(() => {
    if (page.current.signal.aborted) page.current = new AbortController();
    return () => page.current.abort();
  }, []);

  const hold = useCallback((agentIds: readonly string[]) => {
    if (agentIds.length === 0) return () => {};
    const entry = [...agentIds];
    setHeld((prev) => new Set([...prev, entry]));
    return () => setHeld((prev) => new Set([...prev].filter((e) => e !== entry)));
  }, []);

  const store = useCallback((runs: SubagentThread[], request: number) => {
    const newer = runs.filter((r) => (arrivedFrom.current.get(r.agentId) ?? 0) < request);
    for (const r of newer) arrivedFrom.current.set(r.agentId, request);
    setLoaded((prev) => new Map([...prev, ...newer.map((r) => [r.agentId, r] as const)]));
    setErrors((prev) => without(prev, runs.map((r) => r.agentId)));
  }, []);

  useEffect(() => {
    const wanted = new Set([...held].flat());
    const due = subagents.filter(
      ({ agentId, version }) =>
        wanted.has(agentId) &&
        requested.current.get(agentId) !== version &&
        loaded.get(agentId)?.version !== version,
    );
    if (due.length === 0) return;
    for (const { agentId, version } of due) requested.current.set(agentId, version);
    const ids = due.map((s) => s.agentId).join(',');
    const request = ++requests.current;
    const { signal } = page.current;
    const fail = (runs: SubagentSummary[], error: unknown): void => {
      // A later request for the run decides whether it failed.
      const failed = runs.filter((s) => requested.current.get(s.agentId) === s.version);
      if (failed.length > 0) setErrors((prev) => new Map([...prev, ...failed.map((s) => [s.agentId, error] as const)]));
    };
    api
      .getSubagentThreads(sessionId, ids.length <= MAX_IDS_CHARS ? { ids } : {}, signal)
      .then(({ runs }) => {
        store(runs, request);
        const found = new Set(runs.map((r) => r.agentId));
        fail(due.filter((s) => !found.has(s.agentId)), 'The transcript of this subagent was not found.');
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        fail(due, error);
        for (const { agentId, version } of due) {
          if (requested.current.get(agentId) === version) requested.current.delete(agentId);
        }
      });
  }, [sessionId, subagents, held, loaded, attempt, store]);

  const retry = useCallback((agentIds: readonly string[]) => {
    for (const id of agentIds) requested.current.delete(id);
    setErrors((prev) => without(prev, agentIds));
    setAttempt((n) => n + 1);
  }, []);

  const findTurn = useCallback(
    (uuid: string) => {
      const request = ++requests.current;
      const { signal } = page.current;
      api
        .getSubagentThreads(sessionId, { turn: uuid }, signal)
        .then(({ runs }) => store(runs, request))
        .catch((error: unknown) => {
          if (!signal.aborted) console.error('Finding the linked turn failed', error);
        })
        .finally(() => {
          if (!signal.aborted) setSearchedTurn(uuid);
        });
    },
    [sessionId, store],
  );

  const threads = useMemo(() => new Map([...loaded].map(([id, run]) => [id, run.thread])), [loaded]);
  return useMemo(
    () => ({ threads, errors, hold, retry, findTurn, searchedTurn }),
    [threads, errors, hold, retry, findTurn, searchedTurn],
  );
}
