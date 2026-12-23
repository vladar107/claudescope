import type { FastifyInstance } from 'fastify';
import type { SubagentsResponse } from '@claudescope/shared';
import { collectSubagents } from '../data/extensions/subagents.js';

export async function registerSubagentsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/subagents', async (): Promise<SubagentsResponse> => collectSubagents());
}
