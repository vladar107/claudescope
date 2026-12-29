import { execFile, fork, type ChildProcess } from 'node:child_process';
import { get } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { ServerSample } from './session-server.js';

// Must match the interval of the server's samples.
const SAMPLE_MS = 100;

export interface LoadPhase {
  requests: number;
  /** Until the last answer arrived, or until the server died. */
  wallMs: number;
  cpuMs: number;
  peakRssMb: number;
  peakHeapMb: number;
  /** Longest time the server's event loop answered nothing. */
  maxStallMs: number;
  responseBytes: number;
  crashed: boolean;
  statuses: number[];
}

export interface ParallelLoadResult {
  single: LoadPhase;
  parallel: LoadPhase;
  /** CPU the server spent on a load whose client left early, as a share of a whole load. */
  abandonedCpuShare: number;
}

interface Server {
  child: ChildProcess;
  port: number;
  samples: ServerSample[];
  externalPeakRss: number;
  exited: Promise<void>;
  crashed: boolean;
}

const SERVER_ENTRY = fileURLToPath(new URL('./session-server.ts', import.meta.url));
const PS_INTERVAL_MS = 200;

async function startServer(heapMb: number | undefined): Promise<Server> {
  const execArgv = [...process.execArgv, ...(heapMb ? [`--max-old-space-size=${heapMb}`] : [])];
  const child = fork(SERVER_ENTRY, [], { execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const server: Server = { child, port: 0, samples: [], externalPeakRss: 0, crashed: false, exited: Promise.resolve() };
  server.exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      server.crashed = code !== 0 || signal !== null;
      resolve();
    });
  });
  // The server cannot report while it is busy or dying, so its memory is also read from outside.
  const ps = setInterval(() => {
    execFile('ps', ['-o', 'rss=', '-p', String(child.pid)], (err, stdout) => {
      const kb = Number(stdout.trim());
      if (!err && Number.isFinite(kb)) server.externalPeakRss = Math.max(server.externalPeakRss, kb * 1024);
    });
  }, PS_INTERVAL_MS);
  void server.exited.then(() => clearInterval(ps));

  await new Promise<void>((resolve, reject) => {
    child.on('message', (message) => {
      const m = message as ServerSample | { type: 'ready'; port: number };
      if (m.type === 'sample') server.samples.push(m);
      else if (m.type === 'ready') {
        server.port = m.port;
        resolve();
      }
    });
    void server.exited.then(() => reject(new Error('the perf server exited before it was ready')));
  });
  return server;
}

async function stopServer(server: Server): Promise<void> {
  if (server.child.exitCode === null && server.child.signalCode === null) server.child.send({ type: 'stop' });
  const timer = setTimeout(() => server.child.kill('SIGKILL'), 10_000);
  await server.exited;
  clearTimeout(timer);
}

interface Answer {
  status: number;
  bytes: number;
}

function request(port: number, path: string, abandonAfterMs?: number): Promise<Answer> {
  return new Promise((resolve) => {
    let bytes = 0;
    let status = 0;
    const req = get({ host: '127.0.0.1', port, path }, (res) => {
      status = res.statusCode ?? 0;
      res.on('data', (chunk: Buffer) => (bytes += chunk.length));
      res.on('end', () => resolve({ status, bytes }));
      res.on('error', () => resolve({ status: 0, bytes }));
    });
    req.on('error', () => resolve({ status: 0, bytes }));
    if (abandonAfterMs !== undefined) setTimeout(() => req.destroy(), abandonAfterMs);
  });
}

const mb = (bytes: number): number => bytes / 1048576;

function summarize(server: Server, fromMs: number, wallMs: number, answers: Answer[]): LoadPhase {
  const during = server.samples.filter((s) => s.atMs >= fromMs);
  const before = server.samples.filter((s) => s.atMs < fromMs).at(-1);
  const last = during.at(-1);
  let maxStallMs = 0;
  let previous = fromMs;
  for (const sample of during) {
    maxStallMs = Math.max(maxStallMs, sample.atMs - previous - SAMPLE_MS);
    previous = sample.atMs;
  }
  return {
    requests: answers.length,
    wallMs,
    cpuMs: last && before ? last.cpuMs - before.cpuMs : 0,
    peakRssMb: mb(Math.max(server.externalPeakRss, ...during.map((s) => s.rss))),
    peakHeapMb: mb(Math.max(0, ...during.map((s) => s.heapUsed))),
    maxStallMs,
    responseBytes: answers.reduce((sum, a) => sum + a.bytes, 0),
    crashed: server.crashed,
    statuses: answers.map((a) => a.status),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function loadPhase(path: string, requests: number, heapMb: number | undefined): Promise<LoadPhase> {
  const server = await startServer(heapMb);
  try {
    await sleep(300);
    server.externalPeakRss = 0;
    const fromMs = Date.now();
    const start = process.hrtime.bigint();
    const answers = await Promise.all(Array.from({ length: requests }, () => request(server.port, path)));
    const wallMs = Number(process.hrtime.bigint() - start) / 1e6;
    await sleep(300);
    return summarize(server, fromMs, wallMs, answers);
  } finally {
    await stopServer(server);
  }
}

async function abandonedLoad(path: string, single: LoadPhase, heapMb: number | undefined): Promise<number> {
  const server = await startServer(heapMb);
  try {
    await sleep(300);
    const fromMs = Date.now();
    await request(server.port, path, Math.max(20, single.wallMs / 10));
    await sleep(single.wallMs * 1.5 + 300);
    const cpuMs = summarize(server, fromMs, 0, []).cpuMs;
    return single.cpuMs > 0 ? cpuMs / single.cpuMs : 0;
  } finally {
    await stopServer(server);
  }
}

/**
 * Loads one session over HTTP: once, then several times at once, then once with a client that leaves
 * early. The default query is the session page's, which gets image links; an empty query gets the
 * images inline, as `claudescope session --json` does. Each case gets a fresh server process.
 * Close the index first.
 */
export async function runParallelLoad(opts: { sessionId: string; parallel: number; heapMb?: number; query?: string }): Promise<ParallelLoadResult> {
  const path = `/api/sessions/${encodeURIComponent(opts.sessionId)}?${opts.query ?? 'images=url'}`;
  const single = await loadPhase(path, 1, opts.heapMb);
  const parallel = await loadPhase(path, opts.parallel, opts.heapMb);
  const abandonedCpuShare = single.crashed ? 0 : await abandonedLoad(path, single, opts.heapMb);
  return { single, parallel, abandonedCpuShare };
}
