import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { HealthResponse, IndexingProgress } from '@claudescope/shared';
import { api } from '../api/client.js';

export interface ServerStatus {
  ready: boolean | null;
  indexing: IndexingProgress | null;
  building: boolean;
  indexingTick: number;
  dataVersion: number | null;
  updateAvailable: string | null;
  indexer: HealthResponse['indexer'] | null;
  version: string | null;
}

const idleStatus: ServerStatus = {
  ready: null,
  indexing: null,
  building: false,
  indexingTick: 0,
  dataVersion: null,
  updateAvailable: null,
  indexer: null,
  version: null,
};

const StatusContext = createContext<ServerStatus>(idleStatus);

const BUILDING_POLL_MS = 1000;
const UNREACHABLE_POLL_MS = 5000;
const IDLE_POLL_MS = 10_000;

export function StatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ServerStatus>(idleStatus);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const tick = async () => {
      if (document.hidden) return;
      try {
        const h = await api.health();
        if (cancelled) return;
        const building = !h.ready || h.indexing != null;
        setStatus((s) => ({
          ready: h.ready,
          indexing: h.indexing ?? null,
          building,
          indexingTick: building ? s.indexingTick + 1 : s.indexingTick,
          dataVersion: h.dataVersion,
          updateAvailable: h.updateAvailable ?? null,
          indexer: h.indexer ?? null,
          version: h.version,
        }));
        timer = window.setTimeout(() => void tick(), building ? BUILDING_POLL_MS : IDLE_POLL_MS);
      } catch {
        if (cancelled) return;
        timer = window.setTimeout(() => void tick(), UNREACHABLE_POLL_MS);
      }
    };

    const onVisibility = () => {
      if (!document.hidden) {
        window.clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void tick();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return <StatusContext.Provider value={status}>{children}</StatusContext.Provider>;
}

export function useServerStatus(): ServerStatus {
  return useContext(StatusContext);
}
