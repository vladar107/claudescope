import type { FastifyInstance } from 'fastify';
import type { SubagentsResponse } from '@claudescope/shared';
import { collectSubagents } from '../data/subagents.js';

export async function registerSubagentsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/subagents', async (): Promise<SubagentsResponse> => collectSubagents());
}
