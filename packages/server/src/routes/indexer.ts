import type { FastifyInstance } from 'fastify';
import type { IndexerStatus, RebuildStartedResponse } from '@claudescope/shared';
import { isRebuildInFlight, rebuildIndex, reindex } from '../data/indexing/index.js';
import { pauseIndexing, restartIndexing, resumeIndexing, runRemainingPasses } from '../indexer-lifecycle.js';

export async function registerIndexerRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/indexer/stop', async (): Promise<IndexerStatus> => pauseIndexing());

  app.post('/api/indexer/start', async (): Promise<IndexerStatus> => resumeIndexing());

  app.post('/api/indexer/restart', async (): Promise<IndexerStatus> => restartIndexing());

  app.post('/api/index/rebuild', async (_req, reply): Promise<RebuildStartedResponse | undefined> => {
    if (isRebuildInFlight()) {
      void reply.code(409).send({ error: 'a rebuild is already in progress' });
      return;
    }
    rebuildIndex().then(runRemainingPasses, (err) => {
      app.log.error({ err }, 'index rebuild failed');
      reindex().catch((err2) => app.log.error({ err: err2 }, 'post-rebuild recovery failed'));
    });
    void reply.code(202);
    return { started: true };
  });
}
