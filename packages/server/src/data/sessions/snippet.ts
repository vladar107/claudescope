import type { SnippetFormat } from '@claudescope/shared';
import { WORD_PATTERN } from '../../db/search-words.js';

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

interface Cut {
  start: number;
  end: number;
  window: string;
}

function cutWindow(text: string, anchor: number): Cut {
  const start = Math.max(0, anchor - SNIPPET_RADIUS);
  const end = Math.min(text.length, Math.max(0, anchor) + SNIPPET_RADIUS * 2);
  let window = text.slice(start, end);
  if (start > 0) window = '…' + window;
  if (end < text.length) window = window + '…';
  return { start, end, window };
}

function markSpans(window: string, spans: [number, number][]): string {
  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    out += escapeHtml(window.slice(cursor, start));
    out += `<mark>${escapeHtml(window.slice(start, end))}</mark>`;
    cursor = end;
  }
  return out + escapeHtml(window.slice(cursor));
}

export function makeSnippet(text: string, terms: string[], format: SnippetFormat = 'html'): string {
  const lower = text.toLowerCase();
  let firstIdx = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (firstIdx === -1 || i < firstIdx)) firstIdx = i;
  }
  const { window } = cutWindow(text, firstIdx);
  return format === 'plain' ? window : markSpans(window, matchSpans(window, terms));
}

interface WordMatch {
  term: string;
  start: number;
  end: number;
}

function matchedWords(text: string, termOfWord: ReadonlyMap<string, string>): WordMatch[] {
  const matches: WordMatch[] = [];
  for (const { 0: word, index } of text.matchAll(WORD_PATTERN)) {
    const term = termOfWord.get(word);
    if (term !== undefined) matches.push({ term, start: index, end: index + word.length });
  }
  return matches;
}

// The first match whose window holds the most different terms, so that one common word
// far away does not hide the place where the query's words stand together.
function bestAnchor(matches: WordMatch[]): number {
  const inWindow = new Map<string, number>();
  let anchor = -1;
  let most = 0;
  let first = 0;
  let next = 0;
  matches.forEach(({ start }, i) => {
    for (let m = matches[next]; m && (next === i || m.end <= start + SNIPPET_RADIUS * 2); m = matches[++next]) {
      inWindow.set(m.term, (inWindow.get(m.term) ?? 0) + 1);
    }
    for (let m = matches[first]; m && m.start < start - SNIPPET_RADIUS; m = matches[++first]) {
      const left = (inWindow.get(m.term) ?? 0) - 1;
      if (left > 0) inWindow.set(m.term, left);
      else inWindow.delete(m.term);
    }
    if (inWindow.size > most) {
      most = inWindow.size;
      anchor = start;
    }
  });
  return anchor;
}

// `termOfWord` maps each word that ranked search matched to its term in the index.
export function makeRankedSnippet(
  text: string,
  termOfWord: ReadonlyMap<string, string>,
  format: SnippetFormat = 'html',
): string {
  const matches = matchedWords(text, termOfWord);
  const cut = cutWindow(text, bestAnchor(matches));
  if (format === 'plain') return cut.window;
  const shift = cut.start > 0 ? 1 - cut.start : 0;
  const spans = matches
    .filter((m) => m.start >= cut.start && m.end <= cut.end)
    .map((m): [number, number] => [m.start + shift, m.end + shift]);
  return markSpans(cut.window, spans);
}
