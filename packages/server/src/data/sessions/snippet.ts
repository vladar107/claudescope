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

// Splits the text into the same words as `searchWordsSql`, but keeps their positions.
function matchedWords(text: string, termOfWord: ReadonlyMap<string, string>): WordMatch[] {
  const matches: WordMatch[] = [];
  const add = (word: string, start: number, end: number): void => {
    const term = termOfWord.get(word);
    if (term !== undefined) matches.push({ term, start, end });
  };
  for (const run of text.matchAll(/[a-z0-9\u0080-\u{10ffff}]+/giu)) {
    if (/^[a-z0-9]+$/i.test(run[0])) {
      add(run[0].toLowerCase(), run.index, run.index + run[0].length);
      continue;
    }
    // The loop below is slow, and most text in other scripts holds no such word.
    if (!/[a-z0-9]/i.test(run[0].normalize('NFD'))) continue;
    let word = '';
    let start = run.index;
    let at = run.index;
    for (const char of run[0]) {
      const plain = char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
      if (/^[a-z0-9]*$/.test(plain)) {
        if (word === '') start = at;
        word += plain;
      } else {
        add(word, start, at);
        word = '';
      }
      at += char.length;
    }
    add(word, start, at);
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
