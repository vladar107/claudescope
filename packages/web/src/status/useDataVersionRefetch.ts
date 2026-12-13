import { useEffect, useRef } from 'react';
import { useServerStatus } from './StatusProvider.js';

export function useDataVersionRefetch(refetch: (signal: AbortSignal) => void): void {
  const { building, dataVersion } = useServerStatus();
  const lastFetched = useRef<number | null>(null);

  useEffect(() => {
    if (dataVersion === null) return;
    if (lastFetched.current === null) {
      lastFetched.current = dataVersion;
      return;
    }
    if (building || lastFetched.current === dataVersion) return;
    lastFetched.current = dataVersion;
    const controller = new AbortController();
    refetch(controller.signal);
    return () => controller.abort();
  }, [dataVersion, building]);
}
