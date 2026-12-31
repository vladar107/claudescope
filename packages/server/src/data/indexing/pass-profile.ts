import { statSync } from 'node:fs';
import { loadavg } from 'node:os';
import type { ReindexResponse } from '@claudescope/shared';
import { DUCKDB_PATH } from '../../config.js';

export type PassPhase = 'scan' | 'load' | 'usage' | 'edits' | 'sessions' | 'search' | 'secrets' | 'finish';

export interface PassProfile extends ReindexResponse {
  removed: number;
  /** Sessions that the pass derived again. Null when it derived all of them. */
  sessions: number | null;
  phasesMs: Partial<Record<PassPhase, number>>;
  /** CPU of the whole process, so it includes the requests served meanwhile. Far below durationMs means the pass waited. */
  cpuMs: number;
  /** Of the last minute. Always 0 on Windows. */
  loadAvg: number;
  indexMb: number;
}

function indexMb(): number {
  let bytes = 0;
  for (const path of [DUCKDB_PATH, `${DUCKDB_PATH}.wal`]) {
    bytes += statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  }
  return Math.round(bytes / 1e6);
}

export interface PassTimer {
  /** Adds the time since the last call to `phase`. */
  end(phase: PassPhase): void;
  profile(result: ReindexResponse, derived: { removed: number; sessions: number | null }): PassProfile;
}

export function startPassTimer(): PassTimer {
  const cpu = process.cpuUsage();
  const phasesMs: Partial<Record<PassPhase, number>> = {};
  let last = performance.now();
  return {
    end(phase) {
      const now = performance.now();
      phasesMs[phase] = (phasesMs[phase] ?? 0) + now - last;
      last = now;
    },
    profile(result, derived) {
      const used = process.cpuUsage(cpu);
      return {
        ...result,
        ...derived,
        phasesMs: Object.fromEntries(Object.entries(phasesMs).map(([k, ms]) => [k, Math.round(ms)])),
        cpuMs: Math.round((used.user + used.system) / 1000),
        loadAvg: Math.round((loadavg()[0] ?? 0) * 10) / 10,
        indexMb: indexMb(),
      };
    },
  };
}
