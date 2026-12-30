import type { FinderMatch } from './search.js';
import { holdAnchor } from './useScrollRestore.js';

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}
function registry(): HighlightRegistry | null {
  const reg = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
  const Ctor = (globalThis as unknown as { Highlight?: unknown }).Highlight;
  return reg && typeof Ctor === 'function' ? reg : null;
}
function makeHighlight(ranges: Range[]): unknown {
  const Ctor = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;
  return new Ctor(...ranges);
}

function collectRanges(root: HTMLElement, query: string): Range[] {
  const q = query.trim().toLowerCase();
  const ranges: Range[] = [];
  if (!q) return ranges;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (n.parentElement?.closest('[data-finder-ignore]')) return NodeFilter.FILTER_REJECT;
      return n.nodeValue && n.nodeValue.trim()
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue ?? '').toLowerCase();
    let from = 0;
    let idx = text.indexOf(q, from);
    while (idx !== -1) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + q.length);
      ranges.push(range);
      from = idx + q.length;
      idx = text.indexOf(q, from);
    }
  }
  return ranges;
}

let cancelHold = (): void => {};

export function clearHighlights(): void {
  cancelHold();
  const reg = registry();
  if (!reg) return;
  reg.delete('cs-find');
  reg.delete('cs-find-active');
}

function scrollToRange(range: Range): void {
  cancelHold();
  const el = range.startContainer.parentElement;
  const scroller = el?.closest('main.tv-main');
  if (!el || !(scroller instanceof HTMLElement)) return;
  // Lays out the turns around the element, so that the match has a position.
  el.scrollIntoView({ block: 'center' });

  for (let box: HTMLElement | null = el; box && box !== scroller; box = box.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowX)) continue;
    const view = box.getBoundingClientRect();
    const match = range.getBoundingClientRect();
    if (match.left < view.left || match.right > view.right) {
      box.scrollLeft += (match.left + match.right - view.left - view.right) / 2;
    }
  }

  // By the match, because the element around it can be taller than the screen.
  const centred = () => {
    const match = range.getBoundingClientRect();
    return (scroller.clientHeight - match.height) / 2 - (match.top - el.getBoundingClientRect().top);
  };
  let cancelled = false;
  cancelHold = () => {
    cancelled = true;
  };
  // A range whose text was replaced collapses and has no position.
  holdAnchor(scroller, el, centred, () => cancelled || range.collapsed);
}

export function highlightMatchInBlock(
  container: HTMLElement,
  match: FinderMatch,
  query: string,
  scroll: boolean,
): boolean {
  try {
    const el = container.querySelector<HTMLElement>(
      `[data-block-id="${CSS.escape(match.blockId)}"]`,
    );
    if (!el) return false;
    const ranges = collectRanges(el, query);
    if (ranges.length === 0) return false;
    const active = ranges[Math.min(match.occurrenceInBlock, ranges.length - 1)]!;
    const reg = registry();
    if (reg) {
      reg.set('cs-find', makeHighlight(ranges));
      reg.set('cs-find-active', makeHighlight([active]));
    }
    if (scroll) scrollToRange(active);
    return true;
  } catch {
    return false;
  }
}
