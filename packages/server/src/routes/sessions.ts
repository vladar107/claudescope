import type { FastifyInstance } from 'fastify';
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
import { loadSessionData } from '../data/sessions/loader.js';
import { rowToSessionMeta } from '../data/sessions/meta.js';
import { computeSessionFingerprint } from '../data/sessions/fingerprint.js';
import { hasPromptSizedUsage } from '../data/agents/capabilities.js';
import { localMachine } from '../machine.js';
import { connectorById } from '../connectors/registry.js';
import { buildResumeInfo } from '../connectors/resume.js';
import { resolveWindow, subagentsInWindow, truncateToolChars } from '../data/sessions/window.js';

// PROTOTYPE (CLA-70). PROTO_LOAD_SHARE=1: requests for one session share one read and one thread.
// PROTO_LOAD_LIMIT=n: at most n sessions are read at once, and a read stops when its last client left.
const SHARE_LOADS = process.env.PROTO_LOAD_SHARE === '1';
const LOAD_LIMIT = Number(process.env.PROTO_LOAD_LIMIT ?? 0);

interface LoadedSession {
  thread: ReturnType<typeof assembleThread>;
  subagents: ReturnType<typeof buildSubagentRuns>;
}

interface RunningLoad {
  loaded: Promise<LoadedSession>;
  clients: number;
  stop: AbortController;
}

const running = new Map<string, RunningLoad>();
let active = 0;
const waiting: (() => void)[] = [];

async function withLoadSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (LOAD_LIMIT <= 0) return fn();
  if (active >= LOAD_LIMIT) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    signal.throwIfAborted();
    return await fn();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

function loadShared(key: string, onClientGone: (gone: () => void) => void, load: (signal: AbortSignal) => Promise<LoadedSession>): Promise<LoadedSession> {
  let entry = SHARE_LOADS ? running.get(key) : undefined;
  if (!entry) {
    const stop = new AbortController();
    const created: RunningLoad = { stop, clients: 0, loaded: Promise.resolve(null as never) };
    created.loaded = withLoadSlot(stop.signal, () => load(stop.signal)).finally(() => {
      if (running.get(key) === created) running.delete(key);
    });
    if (SHARE_LOADS) running.set(key, created);
    entry = created;
  }
  const mine = entry;
  mine.clients += 1;
  if (LOAD_LIMIT > 0) {
    onClientGone(() => {
      mine.clients -= 1;
      if (mine.clients > 0) return;
      mine.stop.abort();
      if (running.get(key) === mine) running.delete(key);
    });
  }
  return mine.loaded;
}

function intParam(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function imageUrl(sessionId: string, { uuid, position, agentId }: ImageRef): string {
  const path = [sessionId, 'images', uuid, position].map(encodeURIComponent).join('/');
  return `/api/sessions/${path}${agentId === undefined ? '' : `?agent=${encodeURIComponent(agentId)}`}`;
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
    async (req, reply): Promise<SessionDetailResponse | void> => {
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
      const assemble = { deriveContextSizes: hasPromptSizedUsage(meta.connectorId) };
      let loaded: LoadedSession;
      try {
        loaded = await loadShared(
          `${id}:${linksOnly}`,
          (gone) => reply.raw.once('close', () => { if (!reply.raw.writableFinished) gone(); }),
          async (signal) => {
            const { mainEvents, subagents: sources } = await loadSessionData(id, { ...(linksOnly ? { imageChars: 0 } : {}), signal });
            const main = assembleThread(mainEvents, assemble);
            return { thread: main, subagents: buildSubagentRuns(main, sources, assemble) };
          },
        );
      } catch (err) {
        if (reply.raw.destroyed) return;
        throw err;
      }
      let { thread, subagents } = loaded;

      const cwd = readRow(row, 'sessions').str('cwd');
      const isLocal = readRow(row, 'sessions').str('machine_id') === localMachine().id;
      const resume = isLocal ? buildResumeInfo(connectorById(meta.connectorId), id, cwd || null) : undefined;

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
      return res;
    },
  );
}
