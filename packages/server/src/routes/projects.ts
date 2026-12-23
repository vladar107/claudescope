import type { FastifyInstance } from 'fastify';
import { listProjects } from '../data/projects/list.js';

export async function registerProjectsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/projects', () => listProjects());
}
