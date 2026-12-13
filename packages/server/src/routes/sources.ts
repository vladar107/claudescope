import type { FastifyInstance } from 'fastify';
import type { SourcesResponse } from '@claudescope/shared';
import { detectedConnectors } from '../connectors/registry.js';
import { contractHome } from '../util/paths.js';

export async function registerSourcesRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/sources', async (): Promise<SourcesResponse> => {
    return detectedConnectors()
      .map((c) => ({ id: c.id, label: c.label, path: contractHome(c.sourceDir) }));
  });
}
