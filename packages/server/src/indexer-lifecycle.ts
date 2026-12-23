import type { FastifyBaseLogger } from 'fastify';
import type { IndexerStatus, ReindexResponse } from '@claudescope/shared';
import {
  getLastPass,
  getLastPassAt,
  isIndexReady,
  isRebuildInFlight,
  isReindexInFlight,
  reindex,
} from './data/indexing/index.js';
import { reindexIntervalMs } from './settings.js';

let timer: NodeJS.Timeout | null = null;
let paused = false;
let log: FastifyBaseLogger | Console = console;

function disarmTimer(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function rearmTimer(): void {
  disarmTimer();
  const interval = Math.min(reindexIntervalMs(), 2_147_483_647);
  if (paused || interval <= 0) return;
  timer = setInterval(() => {
    reindex()
      .then((res) => {
        if (res.failed > 0) {
          log.warn(
            { reindexed: res.reindexed, failed: res.failed, durationMs: res.durationMs },
            'auto-reindex could not load some files — the index is stale for them',
          );
        } else if (res.reindexed > 0) {
          log.info(
            { reindexed: res.reindexed, durationMs: res.durationMs },
            'auto-reindex picked up changes',
          );
        }
      })
      .catch((err) => log.warn({ err }, 'auto-reindex failed'));
  }, interval);
  timer.unref();
}

export function startIndexer(logger: FastifyBaseLogger): void {
  log = logger;
  reindex()
    .then((res) =>
      log.info(
        { reindexed: res.reindexed, failed: res.failed, durationMs: res.durationMs },
        'initial index build complete',
      ),
    )
    .catch((err) => log.error({ err }, 'initial index build failed'));
  rearmTimer();
}

export function stopIndexerTimer(): void {
  disarmTimer();
}

export function getIndexerStatus(): IndexerStatus {
  const state = !isIndexReady()
    ? 'building'
    : isReindexInFlight()
      ? 'indexing'
      : paused
        ? 'paused'
        : 'watching';
  return {
    state,
    paused,
    intervalMs: reindexIntervalMs(),
    lastPassAt: getLastPassAt(),
    lastPass: getLastPass(),
    rebuilding: isRebuildInFlight(),
  };
}

export async function requestPass(): Promise<ReindexResponse> {
  if (isReindexInFlight()) await reindex().catch(() => {});
  return reindex();
}

export function pauseIndexing(): IndexerStatus {
  paused = true;
  disarmTimer();
  return getIndexerStatus();
}

export async function resumeIndexing(): Promise<IndexerStatus> {
  paused = false;
  rearmTimer();
  if (isIndexReady()) {
    await requestPass();
  } else {
    void reindex().catch(() => {});
  }
  return getIndexerStatus();
}

export async function restartIndexing(): Promise<IndexerStatus> {
  paused = false;
  disarmTimer();
  try {
    if (isIndexReady()) await requestPass();
    else void reindex().catch(() => {});
  } finally {
    rearmTimer();
  }
  return getIndexerStatus();
}

export function resetIndexerLifecycle(): void {
  disarmTimer();
  paused = false;
  log = console;
}
