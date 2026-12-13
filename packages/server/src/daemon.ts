import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HealthResponse } from '@claudescope/shared';
import {
  APP_VERSION,
  CLAUDESCOPE_HOME,
  PORT as DEFAULT_PORT,
  STATE_FILE_MODE,
  autoRestartEnabled,
  ensureStateDir,
} from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SERVER_ENTRY = join(__dirname, 'server.js');
export const DAEMON_FILE = join(CLAUDESCOPE_HOME, 'daemon.json');
export const LOG_FILE = join(CLAUDESCOPE_HOME, 'daemon.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const EXIT_WAIT_MS = 5000;

export interface DaemonRecord {
  pid: number;
  port: number;
  url: string;
  version: string;
  startedAt: string;
}

export function readDaemon(): DaemonRecord | null {
  if (!existsSync(DAEMON_FILE)) return null;
  try {
    return JSON.parse(readFileSync(DAEMON_FILE, 'utf8')) as DaemonRecord;
  } catch {
    return null;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function daemonOwnsPid(pid: number): boolean | 'unknown' {
  const [cmd, args] =
    process.platform === 'win32'
      ? [
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
        ]
      : ['ps', ['-o', 'args=', '-p', String(pid)]];
  let out: string;
  try {
    out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return 'unknown';
  }
  const line = out.trim().toLowerCase();
  if (line === '') return 'unknown';
  return line.includes('claudescope') && line.includes(basename(SERVER_ENTRY).toLowerCase());
}

export async function isHealthy(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function waitForHealth(
  port: number,
  timeoutMs: number,
  onTick?: () => void,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHealthy(port)) return true;
    onTick?.();
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isAlive(pid);
}

export async function fetchDaemonHealth(port: number): Promise<HealthResponse | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return (await res.json()) as HealthResponse;
  } catch {
    return null;
  }
}

// The OS may have reassigned a stale daemon PID to another process.
export async function terminateDaemon(
  record: DaemonRecord,
  owns: (pid: number) => boolean | 'unknown' = daemonOwnsPid,
): Promise<WedgeAction> {
  const action = planWedgeAction(record, owns(record.pid));
  if (action.kind === 'refuse') return action;
  if (action.kind === 'discard') {
    rmSync(DAEMON_FILE, { force: true });
    return action;
  }
  try {
    process.kill(record.pid, 'SIGTERM');
  } catch {}
  if (!(await waitForExit(record.pid, EXIT_WAIT_MS))) {
    throw new Error(
      `could not stop the claudescope daemon (pid ${record.pid}); ` +
        `kill it manually and retry: kill -9 ${record.pid}`,
    );
  }
  rmSync(DAEMON_FILE, { force: true });
  return action;
}

export type ExistingState = 'healthy' | 'stale' | 'wedged' | 'none';
export async function classifyExisting(
  record: DaemonRecord | null,
  aliveFn: (pid: number) => boolean,
  healthyFn: (port: number) => Promise<boolean>,
): Promise<ExistingState> {
  if (!record) return 'none';
  if (!aliveFn(record.pid)) return 'stale';
  return (await healthyFn(record.port)) ? 'healthy' : 'wedged';
}

export type WedgeAction =
  | { kind: 'replace' }
  | { kind: 'discard'; message: string }
  | { kind: 'refuse'; message: string };

export function planWedgeAction(record: DaemonRecord, owned: boolean | 'unknown'): WedgeAction {
  if (owned === true) return { kind: 'replace' };
  if (owned === false) {
    return {
      kind: 'discard',
      message:
        `pid ${record.pid} in daemon.json is not a claudescope process — the PID was ` +
        'reused after a crash. Discarding the stale record without signalling it.',
    };
  }
  return {
    kind: 'refuse',
    message:
      `could not verify that pid ${record.pid} is the claudescope daemon, so it was ` +
      'NOT signalled. Check it yourself and, if it is ours, stop it manually:\n' +
      `  ps -p ${record.pid} -o args=\n` +
      `  kill ${record.pid}`,
  };
}

export function rotateLogIfLarge(): void {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      rmSync(`${LOG_FILE}.1`, { force: true });
      renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {}
}

export function spawnDaemon(port: number): void {
  ensureStateDir();
  rotateLogIfLarge();
  const logFd = openSync(LOG_FILE, 'a', STATE_FILE_MODE);
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, PORT: String(port), OPEN_BROWSER: '0', CLAUDESCOPE_DAEMON: '1' },
  });
  child.unref();
}

export function writeDaemonRecord(port: number, pid: number = process.pid): void {
  ensureStateDir();
  const record: DaemonRecord = {
    pid,
    port,
    url: `http://localhost:${port}`,
    version: APP_VERSION,
    startedAt: new Date().toISOString(),
  };
  const tmp = `${DAEMON_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, DAEMON_FILE);
}

export interface EnsuredDaemon {
  port: number;
  url: string;
}

export interface DaemonProbes {
  alive: (pid: number) => boolean;
  owns: (pid: number) => boolean | 'unknown';
  healthy: (port: number) => Promise<boolean>;
  health: (port: number) => Promise<HealthResponse | null>;
  terminate: (
    record: DaemonRecord,
    owns?: (pid: number) => boolean | 'unknown',
  ) => Promise<WedgeAction>;
  spawn: (port: number) => void;
  waitHealthy: (port: number, timeoutMs: number) => Promise<boolean>;
}

const realProbes: DaemonProbes = {
  alive: isAlive,
  owns: daemonOwnsPid,
  healthy: isHealthy,
  health: fetchDaemonHealth,
  terminate: terminateDaemon,
  spawn: spawnDaemon,
  waitHealthy: waitForHealth,
};

export async function ensureDaemon(
  log: (msg: string) => void = (m) => process.stderr.write(`${m}\n`),
  probes: Partial<DaemonProbes> = {},
): Promise<EnsuredDaemon> {
  const p = { ...realProbes, ...probes };
  const existing = readDaemon();
  const state = await classifyExisting(existing, p.alive, p.healthy);
  if (state === 'healthy' && existing) {
    const runningVersion = (await p.health(existing.port))?.version;
    const skewed = runningVersion !== undefined && runningVersion !== APP_VERSION;
    if (!skewed) return { port: existing.port, url: existing.url };
    if (!autoRestartEnabled()) {
      log(
        `⚠ running claudescope daemon is v${runningVersion}, this CLI is v${APP_VERSION} — ` +
          'run `claudescope restart` to align them',
      );
      return { port: existing.port, url: existing.url };
    }
    log(
      `claudescope daemon is v${runningVersion}, this CLI is v${APP_VERSION} — restarting it…`,
    );
    const action = await p.terminate(existing);
    if (action.kind === 'refuse') {
      log(`⚠ ${action.message}`);
      log('adopting the running daemon without aligning versions');
      return { port: existing.port, url: existing.url };
    }
    if (action.kind === 'discard') log(action.message);
  }
  if (state === 'stale') rmSync(DAEMON_FILE, { force: true });
  if (state === 'wedged' && existing) {
    const action = planWedgeAction(existing, p.owns(existing.pid));
    if (action.kind === 'refuse') throw new Error(action.message);
    if (action.kind === 'discard') {
      log(action.message);
      rmSync(DAEMON_FILE, { force: true });
    } else {
      log(`claudescope daemon (pid ${existing.pid}) is unresponsive; replacing it…`);
      await p.terminate(existing, () => true);
    }
  }

  const port = state === 'healthy' && existing ? existing.port : DEFAULT_PORT;
  log(`starting claudescope daemon on port ${port}…`);
  p.spawn(port);
  if (!(await p.waitHealthy(port, 30_000))) {
    throw new Error('claudescope daemon did not become healthy in time; inspect: claudescope logs');
  }
  return { port, url: `http://localhost:${port}` };
}
