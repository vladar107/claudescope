import { useMemo } from 'react';
import type { MemorySource } from '@claudescope/shared';
import { ApiError } from '../../api/client.js';
import { AgentBadge } from '../../components';
import { MemorySourceCard } from './MemorySourceCard.js';

export function isBenignError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof ApiError && err.status === 0) return true;
  return false;
}

export function collectNames(sources: MemorySource[]): Set<string> {
  return new Set(sources.map((s) => s.title));
}

interface CategoryGroup {
  category?: string;
  sources: MemorySource[];
}

function groupByCategory(sources: MemorySource[]): CategoryGroup[] {
  const order: string[] = [];
  const byCategory = new Map<string, MemorySource[]>();
  const uncategorised: MemorySource[] = [];

  for (const s of sources) {
    if (!s.category) {
      uncategorised.push(s);
      continue;
    }
    if (!byCategory.has(s.category)) {
      byCategory.set(s.category, []);
      order.push(s.category);
    }
    byCategory.get(s.category)!.push(s);
  }

  const groups: CategoryGroup[] = order.map((category) => ({
    category,
    sources: byCategory.get(category)!,
  }));
  if (uncategorised.length > 0) groups.push({ sources: uncategorised });
  return groups;
}

export function ConnectorMemoryCard({
  connectorId,
  label,
  sources,
}: {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}) {
  const knownNames = useMemo(() => collectNames(sources), [sources]);

  const userAuthored = sources.filter((s) => s.provenance === 'user-authored');
  const agentAuthored = sources.filter((s) => s.provenance === 'agent-authored');

  const agentGroups = useMemo(() => groupByCategory(agentAuthored), [agentAuthored]);

  return (
    <section className="tv-memory-connector">
      <header className="tv-memory-connector__head">
        <AgentBadge connectorId={connectorId} />
        <span className="tv-memory-connector__label">{label}</span>
      </header>

      {userAuthored.length > 0 ? (
        <div className="tv-memory-group">
          <h3 className="tv-memory-group__title">Instruction files</h3>
          <div className="tv-memory-group__items">
            {userAuthored.map((s) => (
              <MemorySourceCard key={s.sourcePath} source={s} knownNames={knownNames} />
            ))}
          </div>
        </div>
      ) : null}

      {agentAuthored.length > 0 ? (
        <div className="tv-memory-group">
          <h3 className="tv-memory-group__title">Agent memory</h3>
          {agentGroups.map((group) => (
            <div key={group.category ?? '__none'} className="tv-memory-group__items">
              {group.category ? (
                <h4 className="tv-memory-group__subtitle">{group.category}</h4>
              ) : null}
              {group.sources.map((s) => (
                <MemorySourceCard key={s.sourcePath} source={s} knownNames={knownNames} />
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
