import type { FastifyInstance } from 'fastify';
import type { ExtensionsResponse } from '@claudescope/shared';
import { collectExtensions } from '../data/extensions.js';
import { localProjects } from '../data/local-projects.js';

export async function registerExtensionsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/extensions', async (): Promise<ExtensionsResponse> => collectExtensions(await localProjects()));
}
