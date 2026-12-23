import type { FastifyInstance } from 'fastify';
import type { SkillsResponse } from '@claudescope/shared';
import { localProjects } from '../data/projects/local.js';
import { withSkillSecurityChecks } from '../data/extensions/security/checks.js';
import { collectSkills } from '../data/extensions/skills.js';

export async function registerSkillsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/skills', async (): Promise<SkillsResponse> =>
    withSkillSecurityChecks(await collectSkills(), localProjects),
  );
}
