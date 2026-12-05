/**
 * GET /api/machines — every machine the index knows, from the indexer's
 * machines map: the same source as each session's `machineName`, so the two
 * always agree, and no query per request. The local machine first, then the
 * others by name.
 */

import type { FastifyInstance } from 'fastify';
import type { MachinesResponse } from '@claudescope/shared';
import { getKnownMachines } from '../data/index.js';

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
