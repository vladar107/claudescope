/**
 * Fastify server entrypoint. Boots on {@link PORT}, registers API routes, and
 * (in production) serves the built web assets from disk.
 */

import { existsSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { FetchedPricing } from '@claudescope/shared';
import {
  APP_VERSION,
  DUCKDB_PATH,
  FETCHED_PRICING_PATH,
  OPEN_BROWSER,
  PORT,
  PRICING_REFRESH_INTERVAL_MS,
  SELF_RESTART_INTERVAL_MS,
  WEB_DIST_DIR,
  initStateDir,
} from './config.js';
import { writeDaemonRecord } from './daemon.js';
import { registerRoutes } from './routes/index.js';
import { registerHostGuard, registerMutationGuard, registerSecurityHeaders } from './security.js';
import { startIndexer, stopIndexerTimer } from './indexer-lifecycle.js';
import { seedKnownMachines } from './data/index.js';
import { seedProjectLinks } from './data/project-links.js';
import { refreshPricing } from './data/pricing-refresh.js';
import { maybeSelfRestart } from './self-restart.js';
import { installShutdownHandlers } from './shutdown.js';
import { startSyncScheduler, stopSyncScheduler } from './sync/scheduler.js';
import { refreshLatestVersion } from './update-check.js';
import { openBrowser } from './util/open-browser.js';
import { connectorById, connectors, detectedConnectors } from './connectors/registry.js';
import { contractHome } from './util/paths.js';

/** How old a fetched-pricing snapshot may be before a boot refresh fires. */
const PRICING_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the fetched-pricing snapshot is missing, unparsable, older than
 * {@link PRICING_STALE_MS}, or written by a version that kept no context
 * windows (every session would show a bare context size for up to a day after
 * upgrading otherwise) — i.e. worth refreshing on boot.
 */
function pricingSnapshotIsStale(): boolean {
  try {
    const snapshot = JSON.parse(readFileSync(FETCHED_PRICING_PATH, 'utf8')) as FetchedPricing;
    const fetchedAt = Date.parse(snapshot?.fetchedAt ?? '');
    if (!Number.isFinite(fetchedAt)) return true;
    if (Date.now() - fetchedAt > PRICING_STALE_MS) return true;
    return !Object.values(snapshot.models ?? {}).some((m) => m?.contextWindow !== undefined);
  } catch {
    return true; // missing or corrupt → refresh
  }
}

async function main(): Promise<void> {
  // DuckDB creates index.duckdb/WAL itself with no mode parameter, so the
  // umask is what keeps those owner-only; explicit modes on our own writers
  // below stay as belt-and-braces.
  process.umask(0o077);

  // Create ~/.claudescope and seed the user-editable pricing file before any
  // module touches the index or pricing.
  initStateDir();

  const app = Fastify({
    logger: true,
    // Request URLs carry search queries (/api/search?q=…) and the log is
    // long-lived; failed requests are still logged by the error handler in
    // routes/index.ts.
    disableRequestLogging: true,
  });

  // Reject non-loopback Host headers (anti DNS-rebinding) before anything routes,
  // block cross-origin mutations (CSRF), and lock down what the served SPA may
  // load (CSP). See security.ts.
  registerHostGuard(app);
  registerMutationGuard(app);
  registerSecurityHeaders(app);

  await registerRoutes(app);

  // Machine names and project links come from in-memory state the indexer
  // keeps; seed it from the existing index so sessions carry names before the
  // first pass ends. Not awaited: opening DuckDB can download its extensions,
  // which must not delay listen past the CLI's health wait. A fresh install has
  // no index to seed from.
  if (existsSync(DUCKDB_PATH)) {
    seedKnownMachines().catch((err) => app.log.warn({ err }, 'could not read machine names'));
    seedProjectLinks().catch((err) => app.log.warn({ err }, 'could not read project links'));
  }

  // Kick the initial background build and arm the auto-reindex poller. The
  // indexer-lifecycle module owns both so the Settings page can pause/resume/
  // restart indexing and re-arm the interval at runtime.
  startIndexer(app.log);
  app.addHook('onClose', async () => stopIndexerTimer());
  startSyncScheduler(app.log);
  app.addHook('onClose', async () => stopSyncScheduler());

  // Auto-refresh pricing from LiteLLM: once at boot when the snapshot is
  // missing/stale (>24h), then on an interval so long-running daemons track new
  // models and rate changes. Set PRICING_REFRESH_INTERVAL_MS=0 to disable both
  // (no network calls). No explicit cache-bust is needed: loadPricing's mtime
  // cache picks up the rewritten file on the next reindex poll. Never blocks
  // startup; failures are non-fatal — the loader falls back to last-known /
  // shipped rates.
  if (PRICING_REFRESH_INTERVAL_MS > 0) {
    const runPricingRefresh = (): void => {
      refreshPricing()
        .then((res) =>
          app.log.info(
            { modelCount: res.modelCount, changed: res.changed },
            'pricing refresh complete',
          ),
        )
        .catch((err) => app.log.warn({ err }, 'pricing refresh failed — keeping last-known rates'));
    };

    if (pricingSnapshotIsStale()) runPricingRefresh();
    const pricingTimer = setInterval(runPricingRefresh, PRICING_REFRESH_INTERVAL_MS);
    pricingTimer.unref();
    app.addHook('onClose', async () => clearInterval(pricingTimer));
  }

  // Update-availability check: refresh the daemon-side "latest published
  // version" cache so /api/health can carry `updateAvailable` for the web UI's
  // sidebar nudge. Cheap — getLatestVersion caches on disk for 24h, so the
  // hourly tick mostly re-reads the file and the network is hit ≤ once a day.
  // Dev builds skip it (nothing meaningful to compare against).
  if (APP_VERSION !== '0.0.0-dev') {
    void refreshLatestVersion();
    const updateTimer = setInterval(() => void refreshLatestVersion(), 60 * 60 * 1000);
    updateTimer.unref();
    app.addHook('onClose', async () => clearInterval(updateTimer));
  }

  // Post-update self-heal: periodically check whether the installed
  // `claudescope` on PATH is a newer/different version than this process and,
  // if so, hand off to `claudescope restart` so brew/nix/out-of-band npm
  // upgrades take effect without a manual restart. Dev builds never restart.
  if (SELF_RESTART_INTERVAL_MS > 0 && APP_VERSION !== '0.0.0-dev') {
    const selfRestartTimer = setInterval(() => {
      maybeSelfRestart((m) => app.log.info(m)).catch((err) =>
        app.log.warn({ err }, 'self-restart check failed'),
      );
    }, SELF_RESTART_INTERVAL_MS);
    selfRestartTimer.unref();
    app.addHook('onClose', async () => clearInterval(selfRestartTimer));
  }

  // In production, serve the built SPA. In dev, Vite serves it and proxies /api.
  const servesWeb = existsSync(WEB_DIST_DIR);
  if (servesWeb) {
    await app.register(fastifyStatic, { root: WEB_DIST_DIR });
    // SPA fallback for client-side routing.
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api')) {
        reply.code(404).send({ error: 'Not Found' });
        return;
      }
      reply.sendFile('index.html');
    });
  }

  const detected = detectedConnectors();
  if (detected.length === 0) {
    app.log.warn(
      'no agent source directories found — the app will be empty. Checked: ' +
        connectors.map((c) => `${c.label} (${contractHome(c.sourceDir)})`).join(', ') +
        '. Configure a source on the Settings page or via its env var.',
    );
  }
  await app.listen({ port: PORT, host: '127.0.0.1' });
  // Only a CLI-spawned daemon owns daemon.json; a foreground `npm start` or a
  // dev run must not register itself as the daemon the CLI signals.
  if (process.env.CLAUDESCOPE_DAEMON === '1') writeDaemonRecord(PORT);
  // `claudescope stop`/`restart` SIGTERM this process: drain, close the server
  // and the index cleanly instead of dying mid-write. See shutdown.ts.
  installShutdownHandlers(app);

  const url = `http://localhost:${PORT}`;
  // A human-friendly banner so the app reads like a real local tool, not a
  // bare server log. Shows the detected (configurable) source directories,
  // falling back to the Claude Code dir when nothing was detected yet.
  const sourcesLabel =
    detected.length > 0
      ? detected.map((c) => contractHome(c.sourceDir)).join(', ')
      : contractHome(connectorById(undefined).sourceDir);
  app.log.info(
    '\n' +
      `  Claudescope v${APP_VERSION}\n` +
      `  ▸ URL:      ${url}\n` +
      `  ▸ Sources:  ${sourcesLabel} (read-only)\n` +
      (servesWeb ? '' : '  ▸ Note:     web build not found — run `npm run build` to serve the UI\n'),
  );

  if (OPEN_BROWSER && servesWeb) openBrowser(url);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
