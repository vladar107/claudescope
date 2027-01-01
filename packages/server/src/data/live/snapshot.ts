import { LIVE_WINDOW_MINUTES, type LiveMinuteCost } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { localMachine } from '../../machine.js';
import { reindexIntervalMs } from '../../settings.js';
import { usageGranularity } from '../agents/capabilities.js';
import { isKeptSession } from '../kept/sessions.js';
import { usageRowsSql } from '../../db/counting-rules.js';
import { getDataVersion } from '../indexing/index.js';

export interface SnapshotFile {
  path: string;
  connector_id: unknown;
  mtime_ms: number;
}

export interface LiveSnapshot {
  dataVersion: number;
  files: Map<string, SnapshotFile[]>;
  sessionRows: Map<string, Record<string, unknown>>;
  costMinutes: Map<string, LiveMinuteCost[]>;
}

const MAX_WINDOW_MS = Math.max(...(LIVE_WINDOW_MINUTES as readonly number[])) * 60_000;

export const COST_KEEP_MS = 60 * 60_000;

let snapshot: LiveSnapshot | null = null;
let building: Promise<LiveSnapshot> | null = null;

async function build(): Promise<LiveSnapshot> {
  const version = getDataVersion();
  const floor = Math.floor(Date.now() - MAX_WINDOW_MS - reindexIntervalMs());
  const conn = await getConnection();
  const fileRows = await queryRows(
    conn,
    `SELECT session_id, path, connector_id, mtime_ms FROM files
     WHERE machine_id = ${sqlString(localMachine().id)} AND session_id IN (
       SELECT session_id FROM files WHERE session_id IS NOT NULL AND machine_id = ${sqlString(localMachine().id)}
       GROUP BY session_id HAVING max(mtime_ms) >= ${floor}
     )
     ORDER BY path`,
  );
  const files = new Map<string, SnapshotFile[]>();
  for (const r of fileRows) {
    const id = String(r.session_id);
    if (isKeptSession(id)) continue;
    const entry: SnapshotFile = {
      path: String(r.path),
      connector_id: r.connector_id,
      mtime_ms: Number(r.mtime_ms),
    };
    const list = files.get(id);
    if (list) list.push(entry);
    else files.set(id, [entry]);
  }

  const sessionRows = new Map<string, Record<string, unknown>>();
  if (files.size > 0) {
    const rows = await queryRows(
      conn,
      `SELECT * FROM sessions WHERE id IN (${[...files.keys()].map(sqlString).join(', ')})`,
    );
    for (const row of rows) sessionRows.set(String(row.id), row);
  }

  const costMinutes = new Map<string, LiveMinuteCost[]>();
  const costIds = [...sessionRows]
    .filter(([, row]) => usageGranularity(String(row.connector_id ?? '')) === 'per-response')
    .map(([id]) => id);
  if (costIds.length > 0) {
    const costFloor = Math.floor(Date.now() - COST_KEEP_MS - reindexIntervalMs());
    const rows = await queryRows(
      conn,
      `SELECT e.session_id AS session_id,
              CAST(epoch_ms(e.ts) // 60000 AS BIGINT) AS minute,
              SUM(e.cost_usd) AS cost_usd
       FROM events e
       WHERE e.session_id IN (${costIds.map(sqlString).join(', ')})
         AND ${usageRowsSql('e')}
         AND e.cost_usd > 0
         AND e.ts >= epoch_ms(${costFloor}::BIGINT)
       GROUP BY 1, 2
       ORDER BY 1, 2`,
    );
    for (const r of rows) {
      const id = String(r.session_id);
      const entry = { minute: Number(r.minute), costUsd: Number(r.cost_usd) };
      const list = costMinutes.get(id);
      if (list) list.push(entry);
      else costMinutes.set(id, [entry]);
    }
  }
  return { dataVersion: version, files, sessionRows, costMinutes };
}

function startBuild(): Promise<LiveSnapshot> {
  building ??= build()
    .then((s) => {
      snapshot = s;
      return s;
    })
    .finally(() => {
      building = null;
    });
  return building;
}

export const SNAPSHOT_REFRESH_WAIT_MS = 250;

// Live requests would otherwise queue behind index builds on the shared connection.
export async function getLiveSnapshot(): Promise<LiveSnapshot> {
  if (!snapshot) return startBuild();
  if (snapshot.dataVersion === getDataVersion()) return snapshot;
  const previous = snapshot;
  const refresh = startBuild();
  refresh.catch((err) => {
    console.warn('claudescope: live snapshot refresh failed:', (err as Error).name);
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<LiveSnapshot>((resolve) => {
    timer = setTimeout(() => resolve(previous), SNAPSHOT_REFRESH_WAIT_MS);
  });
  try {
    return await Promise.race([refresh, timeout]);
  } catch {
    return previous;
  } finally {
    clearTimeout(timer);
  }
}
