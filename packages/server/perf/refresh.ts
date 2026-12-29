import { appendFileSync, closeSync, openSync, readSync, statSync, truncateSync } from 'node:fs';
import { reindex } from '../src/data/indexing/index.js';
import { recordStatements, takeStatementTimes, type PhaseTime } from './sql-timing.js';

export interface RefreshStep {
  wallMs: number;
  /** User and system time of the whole process, DuckDB's threads included. */
  cpuMs: number;
  /** The thread that runs our TypeScript. Absent before Node 23.9. */
  mainThreadCpuMs?: number;
  appendedBytes: number;
  phases: PhaseTime[];
}

export interface GrowingRefreshResult {
  file: string;
  fileBytes: number;
  steps: RefreshStep[];
}

const threadCpuUsage = (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage?.bind(process);
const cpuMs = (usage: NodeJS.CpuUsage): number => (usage.user + usage.system) / 1000;

function lineStarts(file: string, lastLines: number): number[] {
  const fd = openSync(file, 'r');
  const chunk = Buffer.allocUnsafe(1 << 20);
  const starts: number[] = [0];
  let position = 0;
  for (let read = readSync(fd, chunk, 0, chunk.length, position); read > 0; read = readSync(fd, chunk, 0, chunk.length, position)) {
    for (let at = chunk.indexOf(0x0a); at !== -1 && at < read; at = chunk.indexOf(0x0a, at + 1)) {
      starts.push(position + at + 1);
      if (starts.length > lastLines + 1) starts.shift();
    }
    position += read;
  }
  closeSync(fd);
  if (starts[starts.length - 1] === position) starts.pop();
  return starts.slice(-lastLines);
}

function readRange(file: string, from: number, to: number): Buffer {
  const out = Buffer.allocUnsafe(to - from);
  const fd = openSync(file, 'r');
  readSync(fd, out, 0, out.length, from);
  closeSync(fd);
  return out;
}

/**
 * Replays the growth of a transcript: cuts the file before its last lines, then appends them again
 * in steps with one index pass per step. The file ends as it started. It must be a disposable copy.
 */
export async function runGrowingRefresh(opts: { file: string; steps: number; linesPerStep: number }): Promise<GrowingRefreshResult> {
  const { file, steps, linesPerStep } = opts;
  const fileBytes = statSync(file).size;
  const starts = lineStarts(file, steps * linesPerStep);
  const usedSteps = Math.min(steps, Math.floor(starts.length / linesPerStep));
  if (!(usedSteps >= 1)) throw new Error(`${file} has too few lines to replay ${steps} steps of ${linesPerStep} lines`);
  const bounds = Array.from({ length: usedSteps }, (_, i) => starts[starts.length - (usedSteps - i) * linesPerStep]);
  const parts = bounds.map((from, i) => readRange(file, from, bounds[i + 1] ?? fileBytes));

  const out: RefreshStep[] = [];
  let restored = 0;
  truncateSync(file, bounds[0]);
  try {
    await reindex();
    await recordStatements();
    takeStatementTimes();
    for (const part of parts) {
      appendFileSync(file, part);
      restored += 1;
      const cpu = process.cpuUsage();
      const thread = threadCpuUsage?.();
      const start = process.hrtime.bigint();
      await reindex();
      out.push({
        wallMs: Number(process.hrtime.bigint() - start) / 1e6,
        cpuMs: cpuMs(process.cpuUsage(cpu)),
        ...(thread && threadCpuUsage ? { mainThreadCpuMs: cpuMs(threadCpuUsage()) - cpuMs(thread) } : {}),
        appendedBytes: part.length,
        phases: takeStatementTimes(),
      });
    }
  } finally {
    for (const part of parts.slice(restored)) appendFileSync(file, part);
  }
  return { file, fileBytes, steps: out };
}

export function phaseMedians(steps: RefreshStep[]): PhaseTime[] {
  const names = new Set(steps.flatMap((s) => s.phases.map((p) => p.phase)));
  const mid = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  return [...names]
    .map((phase) => {
      const perStep = steps.map((s) => s.phases.find((p) => p.phase === phase));
      return {
        phase,
        ms: mid(perStep.map((p) => p?.ms ?? 0)),
        statements: mid(perStep.map((p) => p?.statements ?? 0)),
      };
    })
    .sort((a, b) => b.ms - a.ms);
}
