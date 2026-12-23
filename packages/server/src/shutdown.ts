import type { FastifyInstance } from 'fastify';
import { isReindexInFlight, reindex } from './data/indexing/index.js';
import { closeConnection } from './db/duckdb.js';
import { stopIndexerTimer } from './indexer-lifecycle.js';
import { stopSyncScheduler } from './sync/scheduler.js';

// The daemon's exit timeout must leave room for Fastify to close after the drain.
const DRAIN_MS = 3500;

export interface ShutdownDeps {
  log(msg: string): void;
  stopTimers(): void;
  inFlightPass(): Promise<unknown> | null;
  closeApp(): Promise<void>;
  closeDb(): Promise<void>;
  exit(code: number): void;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function step(deps: ShutdownDeps, what: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (err) {
    deps.log(`shutdown: ${what} failed — ${describe(err)}`);
  }
}

async function drain(pass: Promise<unknown>, drainMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pass.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), drainMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function shutdown(deps: ShutdownDeps, drainMs = DRAIN_MS): Promise<void> {
  deps.log('shutting down — draining');
  await step(deps, 'stopping the indexer', () => deps.stopTimers());

  let pass: Promise<unknown> | null = null;
  try {
    pass = deps.inFlightPass();
  } catch (err) {
    deps.log(`shutdown: could not check for an in-flight index pass — ${describe(err)}`);
  }
  const drained = pass ? await drain(pass, drainMs) : true;

  await step(deps, 'closing the HTTP server', () => deps.closeApp());

  if (drained) {
    await step(deps, 'closing the index', () => deps.closeDb());
  } else {
    deps.log(
      `shutdown: index pass still running after ${drainMs}ms — leaving the index open ` +
        'rather than closing it under a live statement; WAL replay covers it on reopen',
    );
  }

  deps.exit(0);
}

export interface ShutdownHandle {
  handler: (signal: NodeJS.Signals) => void;
  uninstall: () => void;
}

let installed: ShutdownHandle | null = null;

export function installShutdownHandlers(
  app: FastifyInstance,
  overrides: Partial<ShutdownDeps> = {},
): ShutdownHandle {
  if (installed) return installed;

  const deps: ShutdownDeps = {
    log: (msg) => app.log.info(msg),
    stopTimers: () => {
      stopIndexerTimer();
      stopSyncScheduler();
    },
    inFlightPass: () => (isReindexInFlight() ? reindex() : null),
    closeApp: () => app.close(),
    closeDb: closeConnection,
    exit: (code) => process.exit(code),
    ...overrides,
  };

  let shuttingDown = false;
  const handler = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      deps.log(`${signal} during shutdown — exiting now`);
      deps.exit(1);
      return;
    }
    shuttingDown = true;
    deps.log(`${signal} received`);
    void shutdown(deps);
  };

  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
  const handle: ShutdownHandle = {
    handler,
    uninstall: () => {
      process.off('SIGTERM', handler);
      process.off('SIGINT', handler);
      if (installed === handle) installed = null;
    },
  };
  installed = handle;
  return handle;
}
