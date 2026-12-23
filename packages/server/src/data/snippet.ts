import type { SnippetFormat } from '@claudescope/shared';

const SNIPPET_RADIUS = 120;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function matchSpans(window: string, terms: string[]): [number, number][] {
  const haystack = window.toLowerCase();
  const spans: [number, number][] = [];
  for (const term of terms) {
    if (!term) continue;
    const needle = term.toLowerCase();
    for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
      spans.push([i, i + needle.length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function makeSnippet(text: string, terms: string[], format: SnippetFormat = 'html'): string {
  const lower = text.toLowerCase();
  let firstIdx = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (firstIdx === -1 || i < firstIdx)) firstIdx = i;
  }
  const start = firstIdx === -1 ? 0 : Math.max(0, firstIdx - SNIPPET_RADIUS);
  const end = Math.min(text.length, (firstIdx === -1 ? 0 : firstIdx) + SNIPPET_RADIUS * 2);
  let window = text.slice(start, end);
  if (start > 0) window = '…' + window;
  if (end < text.length) window = window + '…';

  if (format === 'plain') return window;

  let out = '';
  let cursor = 0;
  for (const [start, end] of matchSpans(window, terms)) {
    out += escapeHtml(window.slice(cursor, start));
    out += `<mark>${escapeHtml(window.slice(start, end))}</mark>`;
    cursor = end;
  }
  return out + escapeHtml(window.slice(cursor));
}
