import type { FastifyInstance } from 'fastify';
import type { SearchQuery, SearchResponse, SnippetFormat } from '@claudescope/shared';
import { searchLiteral, searchMemory, searchSessions } from '../data/sessions/search.js';
import { localMachine } from '../machine.js';
import { enumParam, type RawQuery } from '../params.js';

const SEARCH_TYPES = ['user', 'assistant', 'all'] as const;
const SEARCH_SCOPES = ['sessions', 'all', 'memory'] as const;

export async function registerSearchRoute(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RawQuery<SearchQuery> }>('/api/search', async (req): Promise<SearchResponse> => {
    const q = (req.query.q ?? '').trim();
    if (!q) return { sessions: [], memory: [] };

    const terms = q.split(/\s+/).filter(Boolean);
    const type = enumParam(req.query.type, 'type', SEARCH_TYPES, 'all');
    const project = req.query.project;
    const scope = enumParam(req.query.scope, 'scope', SEARCH_SCOPES, 'sessions');
    const format: SnippetFormat = req.query.format === 'plain' ? 'plain' : 'html';
    const literal = req.query.literal === 'true' || req.query.literal === '1';
    const machine: unknown = req.query.machine;
    const memoryOnThisMachine = machine === undefined || machine === '' || machine === localMachine().id;

    const sessions =
      scope === 'memory'
        ? []
        : await (literal
            ? searchLiteral(q, type, project, machine, format)
            : searchSessions(q, terms, type, project, machine, format)
          ).catch((err) => {
            req.log.warn({ err }, 'session search failed');
            return [];
          });
    const memory =
      scope === 'sessions' || !memoryOnThisMachine
        ? []
        : await searchMemory(terms, project, format).catch((err) => {
            req.log.warn({ err }, 'memory search failed');
            return [];
          });

    return { sessions, memory };
  });
}
