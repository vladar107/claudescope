import { rmSync, utimesSync } from 'node:fs';
import Fastify from 'fastify';
import { DUCKDB_PATH } from '../src/config.js';
import { closeConnection } from '../src/db/duckdb.js';
import { reindex } from '../src/data/indexing/index.js';
import { loadSessionData } from '../src/data/sessions/loader.js';
import { assembleThread, buildSubagentRuns } from '../src/data/sessions/parser.js';
import { registerRoutes } from '../src/routes/index.js';
import { generateScreenshotSession, type CorpusInfo } from './fixtures.js';
import { runGrowingRefresh } from './refresh.js';
import { runParallelLoad } from './session-load.js';
import type { Metric } from './types.js';
import { median, percentile } from './stats.js';

const NOOP_ITERS = 50;
const SINGLE_FILE_ITERS = 10;
const SEARCH_ITERS = 25;
const ANALYTICS_ITERS = 10;
const SESSION_LOAD_ITERS = 3;
const GROW_STEPS = 8;
const GROW_LINES_PER_STEP = 20;
const PARALLEL_LOADS = 4;
const SCREENSHOT_FILE_BYTES = 6_000_000;

const metric = (
  id: string,
  label: string,
  unit: string,
  samples: number[],
  headline: boolean,
  betterIsLower: boolean,
  itersPerSample = 1,
): Metric => ({
  id,
  label,
  unit,
  value: median(samples),
  headline,
  betterIsLower,
  samples,
  itersPerSample,
});

async function timeit(fn: () => Promise<unknown> | unknown): Promise<number> {
  const t = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

async function samples(fn: () => Promise<unknown> | unknown, runs: number, warmup = 1): Promise<number[]> {
  for (let i = 0; i < warmup; i++) await fn();
  const out: number[] = [];
  for (let i = 0; i < runs; i++) out.push(await timeit(fn));
  return out;
}

async function batchedSamples(
  fn: () => Promise<unknown> | unknown,
  iters: number,
  runs: number,
): Promise<number[]> {
  const batch = async () => {
    for (let i = 0; i < iters; i++) await fn();
  };
  return samples(batch, runs, 2);
}

function discardDb(): void {
  for (const suffix of ['', '.wal', '.tmp']) {
    rmSync(`${DUCKDB_PATH}${suffix}`, { force: true, recursive: true });
  }
}

export async function runAllScenarios(
  info: CorpusInfo,
  opts: { runs: number; projectsDir: string },
): Promise<Metric[]> {
  const { runs } = opts;
  const metrics: Metric[] = [];

  const coldFn = async () => {
    await closeConnection();
    discardDb();
    await reindex();
  };
  const cold = await samples(coldFn, runs);
  metrics.push(
    metric('cold_index.events_per_sec', 'Cold index throughput', 'events/s', cold.map((ms) => info.totalEvents / (ms / 1000)), true, false),
  );
  metrics.push(
    metric('cold_index.mb_per_sec', 'Cold index throughput', 'MB/s', cold.map((ms) => info.totalBytes / 1e6 / (ms / 1000)), false, false),
  );
  metrics.push(metric('cold_index.wall_ms', 'Cold index build', 'ms', cold, false, true));

  const noop = await batchedSamples(() => reindex(), NOOP_ITERS, runs);
  metrics.push(
    metric('noop_reindex.batch_ms', `No-op reindex ×${NOOP_ITERS}`, 'ms', noop, true, true, NOOP_ITERS),
  );

  const oneFile = await batchedSamples(async () => {
    const now = new Date();
    utimesSync(info.largeSessionFile, now, now);
    await reindex();
  }, SINGLE_FILE_ITERS, runs);
  metrics.push(
    metric('single_file_reindex.batch_ms', `Single-file reindex ×${SINGLE_FILE_ITERS}`, 'ms', oneFile, false, true, SINGLE_FILE_ITERS),
  );

  const app = Fastify();
  await registerRoutes(app);
  await app.ready();
  try {
    const searchUrl = `/api/search?q=${encodeURIComponent(info.searchTerm)}`;
    const searchCall = () => app.inject({ method: 'GET', url: searchUrl });
    const search = await batchedSamples(searchCall, SEARCH_ITERS, runs);
    metrics.push(
      metric('search.batch_ms', `Search BM25 ×${SEARCH_ITERS}`, 'ms', search, true, true, SEARCH_ITERS),
    );
    const searchSingles = await samples(searchCall, Math.max(runs, 10));
    metrics.push(metric('search.p95_ms', 'Search BM25 p95', 'ms', [percentile(searchSingles, 95)], false, true));
    metrics.push(metric('search.p50_ms', 'Search BM25 p50', 'ms', [median(searchSingles)], false, true));

    for (const groupBy of ['day', 'project', 'model'] as const) {
      const a = await batchedSamples(
        () => app.inject({ method: 'GET', url: `/api/analytics?groupBy=${groupBy}` }),
        ANALYTICS_ITERS,
        runs,
      );
      metrics.push(
        metric(`analytics.${groupBy}_batch_ms`, `Analytics (${groupBy}) ×${ANALYTICS_ITERS}`, 'ms', a, false, true, ANALYTICS_ITERS),
      );
    }
  } finally {
    await app.close();
  }

  const load = await batchedSamples(async () => {
    const data = await loadSessionData(info.largeSessionId);
    const thread = assembleThread(data.mainEvents);
    buildSubagentRuns(thread, data.subagents);
  }, SESSION_LOAD_ITERS, runs);
  metrics.push(
    metric('session_load.batch_ms', `Session load + assemble ×${SESSION_LOAD_ITERS}`, 'ms', load, false, true, SESSION_LOAD_ITERS),
  );

  // The scenarios below change the corpus, so they run after everything that is compared with main.
  // They are reported and not gated: a failure in them must not cost the run its gated metrics.
  try {
    const growth = await runGrowingRefresh({ file: info.largeSessionFile, steps: GROW_STEPS, linesPerStep: GROW_LINES_PER_STEP });
    metrics.push(metric('growing_session_refresh.step_ms', 'Refresh of a growing session', 'ms', growth.steps.map((s) => s.wallMs), false, true));
    metrics.push(metric('growing_session_refresh.cpu_ms', 'Refresh of a growing session, CPU', 'ms', growth.steps.map((s) => s.cpuMs), false, true));

    const shots = generateScreenshotSession(opts.projectsDir, {
      sessionId: 's_screenshots',
      mainBytes: SCREENSHOT_FILE_BYTES,
      subagentBytes: [SCREENSHOT_FILE_BYTES, SCREENSHOT_FILE_BYTES],
      imageChars: 280_000,
    });
    // A search index left stale would be rebuilt by the first server of the load runs, inside its numbers.
    await reindex({ flushFts: true });
    await closeConnection();
    const loads = await runParallelLoad({ sessionId: shots.sessionId, parallel: PARALLEL_LOADS });
    if (loads.single.crashed || loads.parallel.crashed) throw new Error('the server crashed while it loaded a session');
    const one = (id: string, label: string, unit: string, value: number): Metric => metric(`parallel_session_load.${id}`, label, unit, [value], false, true);
    metrics.push(one('single_ms', 'Session page load', 'ms', loads.single.wallMs));
    metrics.push(one('single_peak_rss_mb', 'Session page load, peak memory', 'MB', loads.single.peakRssMb));
    metrics.push(one('parallel_ms', `Session page load ×${PARALLEL_LOADS} at once`, 'ms', loads.parallel.wallMs));
    metrics.push(one('parallel_peak_rss_mb', `Session page load ×${PARALLEL_LOADS} at once, peak memory`, 'MB', loads.parallel.peakRssMb));
    metrics.push(one('abandoned_cpu_share', 'CPU spent on a load after its client left', 'share', loads.abandonedCpuShare));
  } catch (err) {
    console.warn(`› the refresh and parallel load scenarios stopped: ${err instanceof Error ? err.message : String(err)}`);
  }

  return metrics;
}
