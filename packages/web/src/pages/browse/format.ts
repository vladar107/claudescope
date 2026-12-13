import { formatCount } from '../../components/TokenChips.js';

export function formatDateTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function timeAgo(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  const ms = d.getTime();
  if (Number.isNaN(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 0) return 'just now';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon}mo ago`;
  return `${Math.floor(mon / 12)}y ago`;
}

export function formatDuration(startIso: string | undefined, endIso: string | undefined): string {
  if (!startIso || !endIso) return '';
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) {
    const m = min % 60;
    return m ? `${hr}h ${m}m` : `${hr}h`;
  }
  const day = Math.floor(hr / 24);
  if (day < 7) {
    const h = hr % 24;
    return h ? `${day}d ${h}h` : `${day}d`;
  }
  const week = Math.floor(day / 7);
  const d = day % 7;
  return d ? `${week}w ${d}d` : `${week}w`;
}

function contextRatio(
  tokens: number | null | undefined,
  window: number | null | undefined,
): number | undefined {
  if (tokens == null || window == null) return undefined;
  if (!Number.isFinite(tokens) || !Number.isFinite(window) || window <= 0) return undefined;
  return tokens / window;
}

export function contextLevel(
  tokens: number | null | undefined,
  window: number | null | undefined,
): 'warm' | 'hot' | undefined {
  const ratio = contextRatio(tokens, window);
  if (ratio === undefined) return undefined;
  if (ratio >= 0.95) return 'hot';
  if (ratio >= 0.8) return 'warm';
  return undefined;
}

export function contextLabel(tokens: number, window: number | null | undefined): string {
  const pct = contextPct(tokens, window);
  return pct ? `${formatCount(tokens)} of ${formatCount(window as number)} (${pct})` : formatCount(tokens);
}

export function contextPct(
  tokens: number | null | undefined,
  window: number | null | undefined,
): string {
  const ratio = contextRatio(tokens, window);
  return ratio === undefined ? '' : `${Math.round(ratio * 100)}%`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

export { shortModel } from '../../components/ModelChips.js';
