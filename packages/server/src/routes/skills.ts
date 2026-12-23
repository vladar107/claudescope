import type { FastifyInstance } from 'fastify';
import type { SkillsResponse } from '@claudescope/shared';
import { localProjects } from '../data/local-projects.js';
import { withSkillSecurityChecks } from '../data/security/checks.js';
import { collectSkills } from '../data/skills.js';

export async function registerSkillsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/skills', async (): Promise<SkillsResponse> =>
    withSkillSecurityChecks(await collectSkills(), localProjects),
  );
}
