import type { FastifyInstance } from 'fastify';
import type { SkillsResponse } from '@claudescope/shared';
import { collectSkills } from '../data/skills.js';

export async function registerSkillsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/skills', async (): Promise<SkillsResponse> => collectSkills());
}
