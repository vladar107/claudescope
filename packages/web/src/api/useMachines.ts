import { useEffect, useState } from 'react';
import type { MachineInfo } from '@claudescope/shared';
import { api } from './client.js';
import { useDataVersionRefetch } from '../status/useDataVersionRefetch.js';

export function useMachines(): MachineInfo[] {
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    api
      .listMachines(controller.signal)
      .then(setMachines)
      .catch(() => {
      });
    return () => controller.abort();
  }, []);
  useDataVersionRefetch((signal) => {
    api
      .listMachines(signal)
      .then(setMachines)
      .catch(() => {
      });
  });
  return machines;
}
