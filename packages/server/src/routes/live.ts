import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LiveCountResponse, LiveQuery } from '@claudescope/shared';
import { LIVE_DEFAULT_WINDOW_MINUTES, LIVE_WINDOW_MINUTES } from '@claudescope/shared';
import { countLiveSessions, listLiveSessions, liveSessionDetail } from '../data/live/sessions.js';
import type { RawQuery } from '../params.js';

function windowMsFrom(raw: string | undefined): { windowMinutes: number; windowMs: number } {
  const n = Number(raw);
  const windowMinutes = (LIVE_WINDOW_MINUTES as readonly number[]).includes(n)
    ? n
    : LIVE_DEFAULT_WINDOW_MINUTES;
  return { windowMinutes, windowMs: windowMinutes * 60_000 };
}

function sendWithEtag(req: FastifyRequest, reply: FastifyReply, body: unknown) {
  const payload = JSON.stringify(body);
  const etag = `W/"${createHash('sha1').update(payload).digest('hex')}"`;
  reply.header('ETag', etag).header('Cache-Control', 'no-cache');
  if (req.headers['if-none-match'] === etag) return reply.code(304).send();
  return reply.type('application/json; charset=utf-8').send(payload);
}

export async function registerLiveRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RawQuery<LiveQuery> }>(
    '/api/live/count',
    async (req): Promise<LiveCountResponse> => {
      const { windowMinutes, windowMs } = windowMsFrom(req.query.windowMin);
      return { windowMinutes, count: await countLiveSessions(windowMs) };
    },
  );

  app.get<{ Querystring: RawQuery<LiveQuery> }>(
    '/api/live',
    async (req, reply) => {
      const { windowMinutes, windowMs } = windowMsFrom(req.query.windowMin);
      const full = req.query.detail === 'full';
      const body = await listLiveSessions({ windowMinutes, windowMs }, full, (sessionId, err) => {
        req.log.warn({ sessionId, err: (err as Error).name }, 'live state derivation failed');
      });
      return sendWithEtag(req, reply, body);
    },
  );

  app.get<{ Params: { sessionId: string }; Querystring: RawQuery<LiveQuery> }>(
    '/api/live/:sessionId',
    async (req, reply) => {
      const { windowMs } = windowMsFrom(req.query.windowMin);
      const body = await liveSessionDetail(req.params.sessionId, windowMs, (sessionId, err) => {
        req.log.warn({ sessionId, err: (err as Error).name }, 'live detail derivation failed');
      });
      if (!body) return reply.code(404).send({ error: 'Session not found' });
      return sendWithEtag(req, reply, body);
    },
  );
}
