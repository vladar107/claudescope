import type { FastifyInstance } from 'fastify';
import type { KeptResponse } from '@claudescope/shared';
import { reindex, unlinkedCount } from '../data/indexing/index.js';
import { linkFailures } from '../data/kept/links.js';
import { keptUsedBytes, requestKeptDeletion } from '../data/kept/select.js';
import { isKeptSession, keptSessionCount, sessionsKeptWith } from '../data/kept/sessions.js';
import { keepDeletedSessions } from '../settings.js';

const response = async (): Promise<KeptResponse> => ({
  enabled: keepDeletedSessions(),
  sessions: keptSessionCount(),
  usedBytes: await keptUsedBytes(),
  waiting: unlinkedCount(),
  failures: linkFailures(),
});

export async function registerKeptRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/kept', async (): Promise<KeptResponse> => response());

  app.delete('/api/kept', async (): Promise<KeptResponse> => {
    requestKeptDeletion(null);
    await reindex({ fresh: true });
    return response();
  });

  app.delete<{ Params: { id: string } }>('/api/kept/sessions/:id', async (req, reply): Promise<KeptResponse | undefined> => {
    const { id } = req.params;
    if (!isKeptSession(id)) {
      void reply.code(404).send({ error: 'Not a kept session' });
      return;
    }
    const others = await sessionsKeptWith(id);
    if (others.length > 0) {
      void reply.code(409).send({ error: `Its transcript also holds other sessions: ${others.join(', ')}` });
      return;
    }
    requestKeptDeletion(id);
    await reindex({ fresh: true });
    if (isKeptSession(id)) {
      void reply.code(500).send({ error: 'The kept files could not be deleted' });
      return;
    }
    return response();
  });
}
