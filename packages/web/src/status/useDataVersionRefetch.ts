import { useEffect, useRef } from 'react';
import { useServerStatus } from './StatusProvider.js';

export function useDataVersionRefetch(refetch: (signal: AbortSignal) => void): void {
  const { building, indexing, dataVersion } = useServerStatus();
  // A reload after an upgrade takes minutes over a complete index, so new sessions must show meanwhile.
  const firstBuild = building && !indexing?.reload;
  const lastFetched = useRef<number | null>(null);

  useEffect(() => {
    if (dataVersion === null) return;
    if (lastFetched.current === null) {
      lastFetched.current = dataVersion;
      return;
    }
    if (firstBuild || lastFetched.current === dataVersion) return;
    lastFetched.current = dataVersion;
    const controller = new AbortController();
    refetch(controller.signal);
    return () => controller.abort();
  }, [dataVersion, firstBuild]);
}
