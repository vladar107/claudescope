import type { FastifyInstance } from 'fastify';
import type { ExtensionsResponse } from '@claudescope/shared';
import { collectExtensions } from '../data/extensions/config.js';
import { localProjects } from '../data/projects/local.js';
import { withSecurityChecks } from '../data/extensions/security/checks.js';

export async function registerExtensionsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/extensions', async (): Promise<ExtensionsResponse> =>
    withSecurityChecks(collectExtensions(await localProjects())),
  );
}
