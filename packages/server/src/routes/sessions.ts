import type { FastifyInstance } from 'fastify';
import type {
  SessionDetailResponse,
  SessionFingerprintResponse,
  SessionMeta,
  SessionSort,
} from '@claudescope/shared';
import { isZeroRated, SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import { getConnection, queryRows, sqlLikeEscape, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { displayNameFromCwd, projectIdFromCwd } from '../data/project-id.js';
import { machineFilter, projectFilter } from '../data/analytics-scope.js';
import { getKnownMachines } from '../data/index.js';
import { BadRequestError } from '../params.js';
import { toIso } from './projects.js';
import { assembleThread, buildSubagentRuns } from '../data/parser.js';
import { loadSessionData } from '../data/session-loader.js';
import { computeSessionFingerprint } from '../data/fingerprint.js';
import { contextWindowFor, loadPricing } from '../data/pricing.js';
import {
  DEFAULT_CONNECTOR_ID,
  hasCompactionSignal,
  hasPromptSizedUsage,
  hasSurfaceSignal,
} from '../data/agent-capabilities.js';
import { localMachine } from '../machine.js';
import { connectorById } from '../connectors/registry.js';
import { buildResumeInfo } from '../connectors/resume.js';
import { resolveWindow, subagentsInWindow, truncateToolChars } from '../data/window.js';

function intParam(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function clampInt(raw: string | undefined, dflt: number, min: number, max: number): number {
  const n = raw === undefined ? dflt : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

const DEFAULT_SESSIONS_LIMIT = 50;
const MAX_SESSIONS_LIMIT = 500;
const MAX_SESSIONS_OFFSET = 1_000_000;

const SORT_SQL: Record<SessionSort, string> = {
  recent: 'ended_at DESC NULLS LAST, id',
  oldest: 'started_at ASC NULLS LAST, id',
  tokens: 'total_tokens DESC, id',
  cost: 'total_cost_usd DESC, id',
  messages: 'message_count DESC, id',
  context: 'context_tokens DESC NULLS LAST, id',
};

export function rowToSessionMeta(r: Record<string, unknown>): SessionMeta {
  const rd = readRow(r, 'sessions');
  const cwd = rd.str('project_cwd');
  const modelsStr = rd.str('models');
  const providersStr = rd.str('providers');
  const providers = providersStr ? providersStr.split(',').filter(Boolean) : [];
  const pricing = loadPricing();
  const hasLocalProvider = providers.some((p) => {
    const rates = pricing.providers?.[p.toLowerCase()];
    return rates !== undefined && isZeroRated(rates);
  });
  const connectorId = rd.str('connector_id') || DEFAULT_CONNECTOR_ID;
  const meta: SessionMeta = {
    id: rd.str('id'),
    projectId: cwd ? projectIdFromCwd(cwd) : '',
    projectDisplayName: cwd ? displayNameFromCwd(cwd) : '',
    title: rd.str('title'),
    startedAt: toIso(rd.req('started_at')),
    endedAt: toIso(rd.req('ended_at')),
    messageCount: rd.num('message_count'),
    toolCallCount: rd.num('tool_call_count'),
    totalTokens: rd.num('total_tokens'),
    totalCostUsd: rd.num('total_cost_usd'),
    models: modelsStr ? modelsStr.split(',').filter(Boolean) : [],
    providers,
    sizeBytes: rd.num('size_bytes'),
    hasSidechain: rd.bool('has_sidechain'),
    connectorId,
  };
  if (hasLocalProvider) meta.hasLocalProvider = true;
  if (hasPromptSizedUsage(connectorId) && rd.req('context_tokens') != null) {
    meta.contextTokens = rd.num('context_tokens');
    const window = contextWindowFor(rd.str('context_model'), pricing);
    if (window !== undefined) meta.contextWindow = window;
  }
  if (hasCompactionSignal(connectorId)) meta.compactionCount = rd.num('compaction_count');
  if (rd.bool('title_derived')) meta.titleDerived = true;
  const gitBranch = rd.str('git_branch');
  if (gitBranch) meta.gitBranch = gitBranch;
  const prUrl = rd.str('pr_url');
  if (prUrl) meta.prUrl = prUrl;
  if (hasSurfaceSignal(connectorId)) {
    const surface = rd.str('surface');
    if (surface) meta.surface = surface;
  }
  const machineId = rd.str('machine_id');
  if (machineId) {
    meta.machineId = machineId;
    const machineName = getKnownMachines().get(machineId)?.name;
    if (machineName) meta.machineName = machineName;
  }
  return meta;
}

export async function registerSessionsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: {
      project?: string;
      sort?: string;
      q?: string;
      agent?: string;
      branch?: string;
      surface?: string;
      machine?: string;
      limit?: string;
      offset?: string;
    };
  }>('/api/sessions', async (req, reply): Promise<SessionMeta[]> => {
    const conn = await getConnection();
    const { project, sort, q, agent, branch, surface } = req.query;
    const limit = clampInt(req.query.limit, DEFAULT_SESSIONS_LIMIT, 1, MAX_SESSIONS_LIMIT);
    const offset = clampInt(req.query.offset, 0, 0, MAX_SESSIONS_OFFSET);

    const where: string[] = [];
    if (agent) {
      where.push(`connector_id = ${sqlString(agent)}`);
    }
    if (branch) {
      where.push(`git_branch = ${sqlString(branch)}`);
    }
    if (surface) {
      where.push(`surface = ${sqlString(surface)}`);
    }
    if (project) where.push(await projectFilter(conn, project));
    const machine = machineFilter(req.query.machine);
    if (machine) where.push(machine);
    if (q && q.trim()) {
      const pattern = sqlString('%' + sqlLikeEscape(q.toLowerCase()) + '%');
      const like = (col: string): string => `lower(COALESCE(${col}, '')) LIKE ${pattern} ESCAPE '\\'`;
      where.push(`(${['title', 'git_branch', 'id', 'models'].map(like).join(' OR ')})`);
    }

    const sortKey: SessionSort = Object.hasOwn(SORT_SQL, sort ?? '')
      ? (sort as SessionSort)
      : 'recent';
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [countRow] = await queryRows(conn, `SELECT count(*) AS total FROM sessions ${whereSql}`);
    reply.header(SESSIONS_TOTAL_HEADER, countRow ? readRow(countRow, 'sessions total').num('total') : 0);

    const rows = await queryRows(
      conn,
      `SELECT * FROM sessions ${whereSql} ORDER BY ${SORT_SQL[sortKey]} LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows.map(rowToSessionMeta);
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

  app.get<{
    Params: { id: string };
    Querystring: {
      offset?: string;
      limit?: string;
      around?: string;
      radius?: string;
      tail?: string;
      maxToolChars?: string;
    };
  }>(
    '/api/sessions/:id',
    async (req, reply): Promise<SessionDetailResponse | void> => {
      const conn = await getConnection();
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

      const rows = await queryRows(
        conn,
        `SELECT * FROM sessions WHERE id = ${sqlString(id)}`,
      );
      if (rows.length === 0) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      const row = rows[0] as Record<string, unknown>;
      const meta = rowToSessionMeta(row);

      const { mainEvents, subagents: subagentSources } = await loadSessionData(id);
      const assemble = { deriveContextSizes: hasPromptSizedUsage(meta.connectorId) };
      let thread = assembleThread(mainEvents, assemble);
      let subagents = buildSubagentRuns(thread, subagentSources, assemble);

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
      res.thread = thread;
      res.subagents = subagents;

      if (resume) res.resume = resume;
      return res;
    },
  );
}
