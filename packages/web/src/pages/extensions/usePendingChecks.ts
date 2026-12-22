import { useEffect } from 'react';
import type { ExtensionsResponse, InstalledMcpServer } from '@claudescope/shared';
import { api } from '../../api/client.js';

const POLL_MS = 3000;
const MAX_POLLS = 10;

export function usePendingChecks(
  servers: InstalledMcpServer[],
  onData: (res: ExtensionsResponse) => void,
): void {
  const pending = servers.some((s) => s.check?.state === 'pending');

  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let polls = 0;
    const schedule = () => {
      if (controller.signal.aborted || polls >= MAX_POLLS) return;
      timer = setTimeout(() => {
        polls += 1;
        api
          .extensions(controller.signal)
          .then((res) => {
            if (!controller.signal.aborted) onData(res);
          })
          .catch(() => {})
          .finally(schedule);
      }, POLL_MS);
    };
    schedule();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pending, onData]);
}
