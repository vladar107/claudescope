import type { FastifyInstance } from 'fastify';
import type { HealthResponse, ReindexResponse } from '@claudescope/shared';
import { APP_VERSION } from '../config.js';
import { getDataVersion, getIndexProgress, isIndexReady, reindex } from '../data/indexing/index.js';
import { BadRequestError } from '../params.js';
import { getIndexerStatus } from '../indexer-lifecycle.js';
import { updateAvailable } from '../update-check.js';
import { registerProjectsRoute } from './projects.js';
import { registerProjectLinksRoutes } from './project-links.js';
import { registerSessionsRoutes } from './sessions.js';
import { registerMachinesRoute } from './machines.js';
import { registerKeptRoutes } from './kept.js';
import { registerLiveRoutes } from './live.js';
import { registerSearchRoute } from './search.js';
import { registerAnalyticsRoutes } from './analytics.js';
import { registerSourcesRoute } from './sources.js';
import { registerMemoryRoute } from './memory.js';
import { registerSkillsRoute } from './skills.js';
import { registerSubagentsRoute } from './subagents.js';
import { registerExtensionsRoute } from './extensions.js';
import { registerSettingsRoute } from './settings.js';
import { registerSyncRoutes } from './sync.js';
import { registerIndexerRoutes } from './indexer.js';
import { registerPricingRoute } from './pricing.js';
import { registerSystemRoute } from './system.js';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof BadRequestError) {
      void reply.code(400).send({ error: err.message });
      return;
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 400 && status < 500) {
      void reply.code(status).send({ error: (err as Error).message });
      return;
    }
    req.log.error({ err }, 'unhandled error serving request');
    void reply.code(500).send({ error: 'Internal Server Error' });
  });
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  registerErrorHandler(app);

  app.get('/api/health', async (): Promise<HealthResponse> => {
    const indexing = getIndexProgress();
    const latest = updateAvailable();
    const { state, paused, intervalMs } = getIndexerStatus();
    return {
      status: 'ok',
      version: APP_VERSION,
      ready: isIndexReady(),
      dataVersion: getDataVersion(),
      ...(indexing ? { indexing } : {}),
      ...(latest ? { updateAvailable: latest } : {}),
      indexer: { state, paused, intervalMs },
    };
  });

  await registerProjectsRoute(app);
  await registerProjectLinksRoutes(app);
  await registerSessionsRoutes(app);
  await registerMachinesRoute(app);
  await registerKeptRoutes(app);
  await registerLiveRoutes(app);
  await registerSearchRoute(app);
  await registerAnalyticsRoutes(app);
  await registerSourcesRoute(app);
  await registerMemoryRoute(app);
  await registerSkillsRoute(app);
  await registerSubagentsRoute(app);
  await registerExtensionsRoute(app);
  await registerSettingsRoute(app);
  await registerSyncRoutes(app);
  await registerIndexerRoutes(app);
  await registerPricingRoute(app);
  await registerSystemRoute(app);

  app.post('/api/reindex', async (): Promise<ReindexResponse> => {
    return reindex({ fresh: true });
  });
}
