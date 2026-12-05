import { useEffect, useState } from 'react';
import type { MachineInfo } from '@claudescope/shared';
import { api } from './client.js';
import { useDataVersionRefetch } from '../status/useDataVersionRefetch.js';

/** The synced machines, fetched on mount and refetched when a reindex pass lands. Empty until loaded or if the fetch fails. */
export function useMachines(): MachineInfo[] {
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    api
      .listMachines(controller.signal)
      .then(setMachines)
      .catch(() => {
        /* machine badges are optional — stay hidden */
      });
    return () => controller.abort();
  }, []);
  useDataVersionRefetch((signal) => {
    api
      .listMachines(signal)
      .then(setMachines)
      .catch(() => {
        /* transient — the next change retries */
      });
  });
  return machines;
}
