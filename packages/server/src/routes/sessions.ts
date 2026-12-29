import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  SessionDetailResponse,
  SessionFingerprintResponse,
  SessionMeta,
  SessionDetailQuery,
  SessionsQuery,
} from '@claudescope/shared';
import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import { readRow } from '../db/row.js';
import { BadRequestError, type RawQuery } from '../params.js';
import { assembleThread, buildSubagentRuns } from '../data/sessions/parser.js';
import { listSessions, sessionRow } from '../data/sessions/list.js';
import { linkImages, loadSessionImage, type ImageRef } from '../data/sessions/images.js';
import { answerChunks } from '../data/sessions/answer-chunks.js';
import { sharedAnswer } from '../data/sessions/shared-answer.js';
import { loadSessionData } from '../data/sessions/loader.js';
import { rowToSessionMeta } from '../data/sessions/meta.js';
import { computeSessionFingerprint } from '../data/sessions/fingerprint.js';
import { hasPromptSizedUsage } from '../data/agents/capabilities.js';
import { localMachine } from '../machine.js';
import { connectorById } from '../connectors/registry.js';
import { buildResumeInfo } from '../connectors/resume.js';
import { resolveWindow, subagentsInWindow, truncateToolChars } from '../data/sessions/window.js';

function intParam(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function imageUrl(sessionId: string, { uuid, position, agentId }: ImageRef): string {
  const path = [sessionId, 'images', uuid, position].map(encodeURIComponent).join('/');
  return `/api/sessions/${path}${agentId === undefined ? '' : `?agent=${encodeURIComponent(agentId)}`}`;
}

function whenClosed({ raw }: FastifyReply): AbortSignal {
  const closed = new AbortController();
  if (raw.destroyed) closed.abort();
  else raw.once('close', () => closed.abort());
  return closed.signal;
}

export async function registerSessionsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RawQuery<SessionsQuery> }>('/api/sessions', async (req, reply): Promise<SessionMeta[]> => {
    const { rows, total } = await listSessions(req.query);
    reply.header(SESSIONS_TOTAL_HEADER, total);
    return rows;
  });

  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/fingerprint',
    async (req, reply): Promise<SessionFingerprintResponse | void> => {
      const fp = await computeSessionFingerprint(req.params.id);
      if (!fp) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      return fp;
    },
  );

  app.get<{ Params: { id: string; uuid: string; position: string }; Querystring: { agent?: string } }>(
    '/api/sessions/:id/images/:uuid/:position',
    async (req, reply) => {
      const { id, uuid, position } = req.params;
      const image = await loadSessionImage(id, { uuid, position, agentId: req.query.agent });
      if (!image) return reply.code(404).send({ error: 'Image not found' });
      return reply.header('Cache-Control', 'private, max-age=3600').type(image.mediaType).send(image.bytes);
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: RawQuery<SessionDetailQuery>;
  }>(
    '/api/sessions/:id',
    async (req, reply) => {
      const clientDone = whenClosed(reply);
      const id = req.params.id;

      const offset = intParam(req.query.offset);
      const limit = intParam(req.query.limit);
      const radius = intParam(req.query.radius);
      const tail = intParam(req.query.tail);
      const maxToolChars = intParam(req.query.maxToolChars);
      const around = req.query.around;
      if (tail !== undefined && (offset !== undefined || limit !== undefined || around !== undefined)) {
        throw new BadRequestError('tail cannot be combined with offset, limit, or around');
      }

      const row = await sessionRow(id);
      if (!row) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      const meta = rowToSessionMeta(row);

      const linksOnly = req.query.images === 'url';
      const cwd = readRow(row, 'sessions').str('cwd');
      const isLocal = readRow(row, 'sessions').str('machine_id') === localMachine().id;
      const resume = isLocal ? buildResumeInfo(connectorById(meta.connectorId), id, cwd || null) : undefined;

      const build = async (signal: AbortSignal): Promise<Buffer[]> => {
        const { mainEvents, subagents: subagentSources } = await loadSessionData(id, {
          ...(linksOnly ? { imageChars: 0 } : {}),
          signal,
        });
        // A synchronous reader kept the news that the client has left from arriving.
        await nextTurn();
        signal.throwIfAborted();
        const assemble = { deriveContextSizes: hasPromptSizedUsage(meta.connectorId) };
        let thread = assembleThread(mainEvents, assemble);
        let subagents = buildSubagentRuns(thread, subagentSources, assemble);
        const res: SessionDetailResponse = { meta, thread, subagents };

        if (offset !== undefined || limit !== undefined || around !== undefined || tail !== undefined) {
          const window = resolveWindow(thread, subagents, { offset, limit, around, radius, tail });
          thread = thread.slice(window.offset, window.offset + window.limit);
          subagents = subagentsInWindow(thread, subagents);
          res.window = window;
        }
        if (maxToolChars !== undefined && maxToolChars > 0) {
          thread = truncateToolChars(thread, maxToolChars);
          subagents = subagents.map((r) => ({ ...r, thread: truncateToolChars(r.thread, maxToolChars) }));
        }
        if (linksOnly) {
          const urlOf = (ref: ImageRef) => imageUrl(id, ref);
          thread = linkImages(thread, undefined, urlOf);
          subagents = subagents.map((r) => ({ ...r, thread: linkImages(r.thread, r.agentId, urlOf) }));
        }
        res.thread = thread;
        res.subagents = subagents;

        if (resume) res.resume = resume;
        return answerChunks(res, signal);
      };

      // The fingerprint keeps a page that reloads after a change from getting the answer of an older read.
      const version = await computeSessionFingerprint(id);
      const key = JSON.stringify([meta, resume, version, linksOnly, offset, limit, around, radius, tail, maxToolChars]);
      try {
        const chunks = await sharedAnswer(key, clientDone, build);
        if (clientDone.aborted) return reply.hijack();
        return reply
          .type('application/json; charset=utf-8')
          .header('content-length', chunks.reduce((sum, chunk) => sum + chunk.length, 0))
          .send(Readable.from(chunks, { objectMode: false }));
      } catch (err) {
        if (clientDone.aborted) return reply.hijack();
        throw err;
      }
    },
  );
}
