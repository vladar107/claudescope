import type { FastifyBaseLogger } from 'fastify';
import type { IndexerStatus, ReindexResponse } from '@claudescope/shared';
import {
  getLastPass,
  getLastPassAt,
  hasOutdatedFiles,
  isIndexReady,
  isRebuildInFlight,
  isReindexInFlight,
  reindex,
  setPassListener,
} from './data/indexing/index.js';
import type { PassProfile } from './data/indexing/pass-profile.js';
import { reindexIntervalMs } from './settings.js';

let timer: NodeJS.Timeout | null = null;
let paused = false;
let stopped = false;
let reloading = false;
let log: FastifyBaseLogger | Console = console;

function disarmTimer(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

// Runs one pass after another, so new sessions and a pause never wait for the whole reload.
function reloadOutdated(): void {
  if (reloading) return;
  reloading = true;
  void (async () => {
    while (!paused && !stopped && hasOutdatedFiles()) await reindex();
  })()
    .catch((err) => log.warn({ err }, 'reading transcripts again after an upgrade failed'))
    .finally(() => {
      reloading = false;
    });
}

function logPass(pass: PassProfile): void {
  if (pass.failed > 0) log.warn(pass, 'refresh could not load some files — the index is stale for them');
  else log.info(pass, 'refresh done');
}

export function rearmTimer(): void {
  disarmTimer();
  const interval = Math.min(reindexIntervalMs(), 2_147_483_647);
  if (paused || interval <= 0) return;
  timer = setInterval(() => {
    reindex()
      .then(reloadOutdated)
      .catch((err) => log.warn({ err }, 'auto-reindex failed'));
  }, interval);
  timer.unref();
}

export function startIndexer(logger: FastifyBaseLogger): void {
  log = logger;
  stopped = false;
  setPassListener(logPass);
  reindex()
    .then((res) => {
      log.info(
        { reindexed: res.reindexed, failed: res.failed, durationMs: res.durationMs },
        'initial index build complete',
      );
      reloadOutdated();
    })
    .catch((err) => log.error({ err }, 'initial index build failed'));
  rearmTimer();
}

export function stopIndexerTimer(): void {
  stopped = true;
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
    reloadOutdated();
  } else {
    void reindex().then(reloadOutdated).catch(() => {});
  }
  return getIndexerStatus();
}

export async function restartIndexing(): Promise<IndexerStatus> {
  paused = false;
  disarmTimer();
  try {
    if (isIndexReady()) {
      await requestPass();
      reloadOutdated();
    } else {
      void reindex().then(reloadOutdated).catch(() => {});
    }
  } finally {
    rearmTimer();
  }
  return getIndexerStatus();
}

export function resetIndexerLifecycle(): void {
  disarmTimer();
  paused = false;
  stopped = false;
  log = console;
  setPassListener(null);
}
