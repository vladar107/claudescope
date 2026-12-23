import type { FastifyInstance } from 'fastify';
import type { MachinesResponse } from '@claudescope/shared';
import { getKnownMachines } from '../data/projects/machines.js';

export async function registerMachinesRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/machines', async (): Promise<MachinesResponse> =>
    [...getKnownMachines()]
      .map(([id, m]) => ({ id, name: m.name, isLocal: m.isLocal }))
      .sort(
        (a, b) =>
          Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      ),
  );
}
