export interface Variant {
  name: string;
  /** Sessions that a file, branch, ticket or PR of the query names go first. */
  facets?: boolean;
  /** Sessions related to the first results take the last places. */
  related?: boolean;
}

export const RELATED_SEEDS = 3;

export function facetsFirst(sessions: string[], facet: Set<string> | null): string[] {
  if (!facet) return sessions;
  const named = sessions.filter((id) => facet.has(id));
  return [...new Set([...named, ...facet, ...sessions])];
}

export function withRelated(shown: string[], related: string[], limit: number): string[] {
  const fresh = [...new Set(related)].filter((id) => !shown.includes(id));
  const keep = Math.max(RELATED_SEEDS, limit - Math.min(fresh.length, Math.max(1, Math.floor(limit / 3))));
  return [...shown.slice(0, keep), ...fresh].slice(0, limit);
}
