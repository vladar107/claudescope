import type { SkillUsage } from '@claudescope/shared';

export type SortKey = 'name' | 'uses' | 'lastUsed';

export interface SortState {
  key: SortKey;
  dir: 'asc' | 'desc';
}

interface UsageRow {
  name: string;
  usage?: SkillUsage;
}

function sortValue(s: UsageRow, key: SortKey): number {
  if (key === 'uses') return s.usage?.calls ?? -1;
  const iso = s.usage?.lastUsedAt;
  if (!iso) return -1;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? -1 : ms;
}

export function sortRows<T extends UsageRow>(items: T[], sort: SortState): T[] {
  const rows = [...items];
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  if (sort.key === 'name') {
    rows.sort((a, b) => (sort.dir === 'asc' ? byName(a, b) : byName(b, a)));
    return rows;
  }
  rows.sort((a, b) => {
    const delta = sortValue(a, sort.key) - sortValue(b, sort.key);
    if (delta !== 0) return sort.dir === 'asc' ? delta : -delta;
    return byName(a, b);
  });
  return rows;
}

export function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className,
}: {
  label: string;
  sortKey: SortKey;
  sort: SortState;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = sort.key === sortKey;
  return (
    <th className={className} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={active ? 'tv-skills__sort is-active' : 'tv-skills__sort'}
        aria-pressed={active}
        onClick={() => onSort(sortKey)}
      >
        {label}
        {active ? (
          <span className="tv-skills__car" aria-hidden="true">
            {sort.dir === 'asc' ? '↑' : '↓'}
          </span>
        ) : null}
      </button>
    </th>
  );
}
