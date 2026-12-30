import type { SearchCall } from './calls.js';
import type { Hit, Words } from './hits.js';

/** Which messages match a query with a digit: `every` term (shipped), `any` term, or those with every term first. */
export type Match = 'every' | 'any' | 'every-first';
/** What fills the answer: messages (shipped), the best message of each session, or sessions by covered terms too. */
export type Unit = 'message' | 'session' | 'session-coverage';

export interface Variant {
  name: string;
  /** The variant that this one adds a single idea to. */
  base: string;
  words: Words;
  match: Match;
  unit: Unit;
  facets?: boolean;
  /** Sessions related to the first results take the last places. */
  related?: boolean;
}

const MAX_MESSAGES = 50;
export const RELATED_SEEDS = 3;

export function matching(call: SearchCall, hits: Hit[], terms: string[], match: Match): Hit[] {
  if (call.literal || match === 'any' || !/\d/.test(call.query)) return hits;
  const every = hits.filter((h) => h.terms.length === terms.length);
  return match === 'every' ? every : [...every, ...hits.filter((h) => h.terms.length !== terms.length)];
}

const distinct = (hits: Hit[]): string[] => [...new Set(hits.map((h) => h.sessionId))];

/** The sessions that an answer with room for `limit` results shows, in order. */
export function shownSessions(hits: Hit[], terms: string[], unit: Unit, limit: number): string[] {
  if (unit === 'message') return distinct(hits.slice(0, Math.min(MAX_MESSAGES, limit)));
  if (unit === 'session' || hits.every((h) => h.terms.length === 0)) return distinct(hits).slice(0, limit);
  const sessions = new Map<string, { best: number; terms: Set<string> }>();
  for (const h of hits) {
    const s = sessions.get(h.sessionId) ?? { best: 0, terms: new Set<string>() };
    s.best = Math.max(s.best, h.score);
    for (const t of h.terms) s.terms.add(t);
    sessions.set(h.sessionId, s);
  }
  const score = (s: { best: number; terms: Set<string> }): number => (s.best * s.terms.size) / Math.max(1, terms.length);
  return [...sessions].sort((a, b) => score(b[1]) - score(a[1])).slice(0, limit).map(([id]) => id);
}

export function facetsFirst(hits: Hit[], facet: Set<string> | null): Hit[] {
  if (!facet) return hits;
  const named = hits.filter((h) => facet.has(h.sessionId));
  const seen = new Set(named.map((h) => h.sessionId));
  const linkedOnly = [...facet].filter((id) => !seen.has(id)).map((sessionId) => ({ sessionId, score: 0, exact: false, terms: [] }));
  return [...named, ...linkedOnly, ...hits.filter((h) => !facet.has(h.sessionId))];
}

export function withRelated(shown: string[], related: string[], limit: number): string[] {
  const fresh = [...new Set(related)].filter((id) => !shown.includes(id));
  const keep = Math.max(RELATED_SEEDS, limit - Math.min(fresh.length, Math.max(1, Math.floor(limit / 3))));
  return [...shown.slice(0, keep), ...fresh].slice(0, limit);
}
