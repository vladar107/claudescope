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
  SECURITY_CHECK_INTERVAL_MS,
  SELF_RESTART_INTERVAL_MS,
  WEB_DIST_DIR,
  initStateDir,
} from './config.js';
import { writeDaemonRecord } from './daemon.js';
import { registerRoutes } from './routes/index.js';
import { registerHostGuard, registerMutationGuard, registerSecurityHeaders } from './security.js';
import { startIndexer, stopIndexerTimer } from './indexer-lifecycle.js';
import { seedKeptSessions } from './data/kept/sessions.js';
import { seedKnownMachines } from './data/projects/machines.js';
import { seedProjectLinks } from './data/projects/links.js';
import { refreshPricing } from './data/pricing/refresh.js';
import { refreshSecurityChecks } from './data/extensions/security/checks.js';
import { maybeSelfRestart } from './self-restart.js';
import { installShutdownHandlers } from './shutdown.js';
import { startSyncScheduler, stopSyncScheduler } from './sync/scheduler.js';
import { refreshLatestVersion } from './update-check.js';
import { openBrowser } from './util/open-browser.js';
import { connectorById, connectors, detectedConnectors } from './connectors/registry.js';
import { contractHome } from './util/paths.js';

const PRICING_STALE_MS = 24 * 60 * 60 * 1000;

function pricingSnapshotIsStale(): boolean {
  try {
    const snapshot = JSON.parse(readFileSync(FETCHED_PRICING_PATH, 'utf8')) as FetchedPricing;
    const fetchedAt = Date.parse(snapshot?.fetchedAt ?? '');
    if (!Number.isFinite(fetchedAt)) return true;
    if (Date.now() - fetchedAt > PRICING_STALE_MS) return true;
    return !Object.values(snapshot.models ?? {}).some((m) => m?.contextWindow !== undefined);
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  process.umask(0o077);

  initStateDir();

  const app = Fastify({
    // Some connectors build turn ids longer than the default of 100 characters.
    routerOptions: { maxParamLength: 512 },
    logger: true,
    disableRequestLogging: true,
  });

  registerHostGuard(app);
  registerMutationGuard(app);
  registerSecurityHeaders(app);

  await registerRoutes(app);

  if (existsSync(DUCKDB_PATH)) {
    seedKnownMachines().catch((err) => app.log.warn({ err }, 'could not read machine names'));
    seedKeptSessions().catch((err) => app.log.warn({ err }, 'could not read which sessions are kept'));
    seedProjectLinks().catch((err) => app.log.warn({ err }, 'could not read project links'));
  }

  startIndexer(app.log);
  app.addHook('onClose', async () => stopIndexerTimer());
  startSyncScheduler(app.log);
  app.addHook('onClose', async () => stopSyncScheduler());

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

  if (SECURITY_CHECK_INTERVAL_MS > 0) {
    const runSecurityChecks = (): void => {
      refreshSecurityChecks()
        .then((res) => {
          if (res && res.queried > 0) app.log.info(res, 'security checks refreshed');
        })
        // The error is not logged: a request body names the user's packages.
        .catch(() => app.log.warn('security check refresh failed — keeping the last answers'));
    };
    runSecurityChecks();
    const securityTimer = setInterval(runSecurityChecks, SECURITY_CHECK_INTERVAL_MS);
    securityTimer.unref();
    app.addHook('onClose', async () => clearInterval(securityTimer));
  }

  if (APP_VERSION !== '0.0.0-dev') {
    void refreshLatestVersion();
    const updateTimer = setInterval(() => void refreshLatestVersion(), 60 * 60 * 1000);
    updateTimer.unref();
    app.addHook('onClose', async () => clearInterval(updateTimer));
  }

  if (SELF_RESTART_INTERVAL_MS > 0 && APP_VERSION !== '0.0.0-dev') {
    const selfRestartTimer = setInterval(() => {
      maybeSelfRestart((m) => app.log.info(m)).catch((err) =>
        app.log.warn({ err }, 'self-restart check failed'),
      );
    }, SELF_RESTART_INTERVAL_MS);
    selfRestartTimer.unref();
    app.addHook('onClose', async () => clearInterval(selfRestartTimer));
  }

  const servesWeb = existsSync(WEB_DIST_DIR);
  if (servesWeb) {
    await app.register(fastifyStatic, { root: WEB_DIST_DIR });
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
  if (process.env.CLAUDESCOPE_DAEMON === '1') writeDaemonRecord(PORT);
  installShutdownHandlers(app);

  const url = `http://localhost:${PORT}`;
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
