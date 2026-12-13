import type { AnalyticsGroupBy } from '@claudescope/shared';
import { agentLabel, formatCount, formatCost } from '../../components/index.js';

export { formatCount, formatCost };

export function formatPct(ratio: number): string {
  if (!Number.isFinite(ratio)) return '0%';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatPerCost(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n >= 0.01) return formatCost(n);
  return `$${n.toFixed(4)}`;
}

export function shortKey(key: string, groupBy: AnalyticsGroupBy): string {
  if (!key) return '(none)';
  if (groupBy === 'day') return key;
  if (groupBy === 'agent') return agentLabel(key);
  if (groupBy === 'model') {
    return key.replace(/-\d{8}$/, '');
  }
  const parts = key.split('-').filter(Boolean);
  if (parts.length <= 2) return key;
  return parts.slice(-2).join('-');
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export const TIME_ZONE = browserTimeZone();

export function todayInTimeZone(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((candidate) => candidate.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
