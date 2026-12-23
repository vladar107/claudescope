import { useCallback, useEffect, useState, type DependencyList } from 'react';

export interface ApiState<T> {
  data: T | null;
  loading: boolean;
  error: unknown;
  reload: () => void;
  // Replaces fields of loaded data without a reload.
  patch: (part: Partial<T>) => void;
}

// Loads again when `deps` change. Data stays while a reload runs, so a page can keep showing it;
// `loading` stays true until the first enabled load ends.
export function useApi<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  { enabled = true }: { enabled?: boolean } = {},
): ApiState<T> {
  const [state, setState] = useState<{ data: T | null; loading: boolean; error: unknown }>({
    data: null,
    loading: true,
    error: null,
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true, error: null }));
    load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ data, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ data: null, loading: false, error });
      });
    return () => controller.abort();
  }, [enabled, attempt, ...deps]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const patch = useCallback(
    (part: Partial<T>) => setState((s) => (s.data === null ? s : { ...s, data: { ...s.data, ...part } })),
    [],
  );
  return { ...state, reload, patch };
}
