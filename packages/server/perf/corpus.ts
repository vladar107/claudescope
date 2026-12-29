import { reindex } from '../src/data/indexing/index.js';
import { closeConnection } from '../src/db/duckdb.js';
import { phaseMedians, runGrowingRefresh, type GrowingRefreshResult } from './refresh.js';
import { runParallelLoad, type LoadPhase, type ParallelLoadResult } from './session-load.js';
import { median } from './stats.js';

export interface CorpusOptions {
  growFile?: string;
  steps: number;
  linesPerStep: number;
  sessionId?: string;
  parallel: number;
  heapMb?: number;
  loadQuery?: string;
}

export interface CorpusResult {
  indexMs: number;
  indexedFiles: number;
  refresh?: GrowingRefreshResult;
  load?: ParallelLoadResult;
}

const fixed = (n: number): string => (n >= 100 ? n.toFixed(0) : n.toFixed(1));

function printRefresh(refresh: GrowingRefreshResult): void {
  const { steps } = refresh;
  const wall = median(steps.map((s) => s.wallMs));
  const cpu = median(steps.map((s) => s.cpuMs));
  const thread = steps.every((s) => s.mainThreadCpuMs !== undefined) ? median(steps.map((s) => s.mainThreadCpuMs ?? 0)) : undefined;
  const phases = phaseMedians(steps);
  const inStatements = phases.reduce((sum, p) => sum + p.ms, 0);
  console.log(`\n› refresh of ${refresh.file} (${(refresh.fileBytes / 1e6).toFixed(1)} MB), median of ${steps.length} steps`);
  console.log(`  appended per step     ${fixed(median(steps.map((s) => s.appendedBytes)) / 1024)} KB`);
  console.log(`  elapsed               ${fixed(wall)} ms`);
  console.log(`  CPU, whole process    ${fixed(cpu)} ms`);
  if (thread !== undefined) console.log(`  CPU, main thread      ${fixed(thread)} ms`);
  console.log(`  in DuckDB statements  ${fixed(inStatements)} ms`);
  for (const p of phases) console.log(`    ${p.phase.padEnd(30)} ${fixed(p.ms).padStart(8)} ms  ${String(p.statements).padStart(3)} statements`);
}

function printLoad(label: string, phase: LoadPhase): void {
  console.log(
    `  ${label.padEnd(12)} ${fixed(phase.wallMs).padStart(8)} ms  CPU ${fixed(phase.cpuMs).padStart(8)} ms  ` +
      `peak RSS ${fixed(phase.peakRssMb).padStart(6)} MB  heap ${fixed(phase.peakHeapMb).padStart(6)} MB  ` +
      `stall ${fixed(phase.maxStallMs).padStart(6)} ms  ${phase.crashed ? 'CRASHED' : `status ${[...new Set(phase.statuses)].join(',')}`}`,
  );
}

export async function runCorpusScenarios(opts: CorpusOptions): Promise<CorpusResult> {
  const start = process.hrtime.bigint();
  const pass = await reindex();
  const indexMs = Number(process.hrtime.bigint() - start) / 1e6;
  console.log(`› index pass: ${pass.reindexed} files in ${(indexMs / 1000).toFixed(1)} s (${pass.failed} failed)`);
  const result: CorpusResult = { indexMs, indexedFiles: pass.reindexed };

  if (opts.growFile) {
    result.refresh = await runGrowingRefresh({ file: opts.growFile, steps: opts.steps, linesPerStep: opts.linesPerStep });
    printRefresh(result.refresh);
  }
  // A search index left stale would be rebuilt by the first server of the load runs, inside its numbers.
  await reindex({ flushFts: true });
  await closeConnection();
  if (opts.sessionId) {
    result.load = await runParallelLoad({ sessionId: opts.sessionId, parallel: opts.parallel, heapMb: opts.heapMb, query: opts.loadQuery });
    const query = opts.loadQuery === undefined ? '' : `, query "${opts.loadQuery}"`;
    console.log(`\n› session load of ${opts.sessionId}${query}${opts.heapMb ? `, heap limit ${opts.heapMb} MB` : ''}`);
    printLoad('once', result.load.single);
    printLoad(`${opts.parallel} at once`, result.load.parallel);
    console.log(`  a client that left early still cost ${(result.load.abandonedCpuShare * 100).toFixed(0)}% of the CPU of a whole load`);
  }
  return result;
}
