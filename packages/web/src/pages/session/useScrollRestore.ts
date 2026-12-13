import { useEffect, useRef, type RefObject } from 'react';
import type { ThreadItem } from '@claudescope/shared';

const STORAGE_PREFIX = 'claudescope-scroll:';
const SAVE_THROTTLE_MS = 300;

interface SavedPlace {
  uuid: string;
  index: number;
  delta: number;
}

export function parseSavedPlace(raw: string | null): SavedPlace | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return null;
    const { uuid, index, delta } = v as Record<string, unknown>;
    if (typeof uuid !== 'string' || uuid === '') return null;
    if (typeof index !== 'number' || !Number.isFinite(index) || index < 0) return null;
    if (typeof delta !== 'number' || !Number.isFinite(delta)) return null;
    return { uuid, index, delta };
  } catch {
    return null;
  }
}

export function resolveAnchor(
  saved: SavedPlace,
  indexByUuid: Map<string, number>,
  items: readonly { uuid: string }[],
): { uuid: string; exact: boolean } | null {
  if (indexByUuid.has(saved.uuid)) return { uuid: saved.uuid, exact: true };
  const nearest = items[Math.min(saved.index, items.length - 1)];
  return nearest ? { uuid: nearest.uuid, exact: false } : null;
}

function pickAnchor(
  thread: HTMLElement,
  scrollerTop: number,
): { el: HTMLElement; delta: number } | null {
  const articles = thread.querySelectorAll<HTMLElement>(':scope > article.tv-turn');
  if (articles.length === 0) return null;
  let lo = 0;
  let hi = articles.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (articles[mid]!.getBoundingClientRect().bottom > scrollerTop) hi = mid;
    else lo = mid + 1;
  }
  const el = articles[lo]!;
  const rect = el.getBoundingClientRect();
  if (rect.bottom <= scrollerTop) return null;
  return { el, delta: rect.top - scrollerTop };
}

const HOLD_MS = 1200;

// Lazy layout shifts the target as estimated turn heights become known.
export function holdAnchor(
  scroller: HTMLElement,
  el: HTMLElement,
  targetDelta: () => number,
  isCancelled: () => boolean,
): void {
  const start = performance.now();
  let expected: number | null = null;
  const step = () => {
    if (isCancelled() || !el.isConnected) return;
    if (expected !== null && Math.abs(scroller.scrollTop - expected) > 1) return;
    const offset = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const diff = offset - targetDelta();
    if (Math.abs(diff) > 1) scroller.scrollTop += diff;
    expected = scroller.scrollTop;
    if (performance.now() - start < HOLD_MS) requestAnimationFrame(step);
  };
  step();
}

const initialLoadSessionId: string | null = (() => {
  if (typeof window === 'undefined') return null;
  const id = /^\/sessions\/([^/]+)/.exec(window.location.pathname)?.[1];
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
})();

export function useScrollRestore({
  sessionId,
  items,
  mounted,
  allMounted,
  ensureMounted,
  threadRef,
}: {
  sessionId: string;
  items: ThreadItem[];
  mounted: number;
  allMounted: boolean;
  ensureMounted: (uuid: string) => void;
  threadRef: RefObject<HTMLDivElement | null>;
}): void {
  const indexByUuid = useRef(new Map<string, number>());
  indexByUuid.current = new Map(items.map((it, i) => [it.uuid, i]));

  useEffect(() => {
    const key = STORAGE_PREFIX + sessionId;
    const scroller = threadRef.current?.closest('main.tv-main');
    if (!(scroller instanceof HTMLElement)) return;

    const save = () => {
      const thread = threadRef.current;
      if (!thread || thread.getClientRects().length === 0) return;
      try {
        if (scroller.scrollTop <= 4) {
          sessionStorage.removeItem(key);
          return;
        }
        const anchor = pickAnchor(thread, scroller.getBoundingClientRect().top);
        if (!anchor) return;
        const index = indexByUuid.current.get(anchor.el.id);
        if (index === undefined) return;
        const place: SavedPlace = { uuid: anchor.el.id, index, delta: anchor.delta };
        sessionStorage.setItem(key, JSON.stringify(place));
      } catch {}
    };

    let timer: number | null = null;
    const onScroll = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        save();
      }, SAVE_THROTTLE_MS);
    };
    const flush = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      save();
    };

    scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', flush);
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', flush);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [sessionId, threadRef]);

  const restoredForId = useRef<string | null>(null);
  const holdCancelled = useRef(false);
  // The shared scroller outlives this page.
  useEffect(() => {
    holdCancelled.current = false;
    return () => {
      holdCancelled.current = true;
    };
  }, [sessionId]);
  useEffect(() => {
    if (restoredForId.current === sessionId) return;
    if (sessionId !== initialLoadSessionId || window.location.hash) {
      restoredForId.current = sessionId;
      return;
    }
    let saved: SavedPlace | null = null;
    try {
      saved = parseSavedPlace(sessionStorage.getItem(STORAGE_PREFIX + sessionId));
    } catch {}
    if (!saved) {
      restoredForId.current = sessionId;
      return;
    }
    const place = saved;
    const anchor = resolveAnchor(place, indexByUuid.current, items);
    if (!anchor) {
      restoredForId.current = sessionId;
      return;
    }
    const el = document.getElementById(anchor.uuid);
    if (!el) {
      if (allMounted) restoredForId.current = sessionId;
      else ensureMounted(anchor.uuid);
      return;
    }
    restoredForId.current = sessionId;
    const scroller = el.closest('main.tv-main');
    if (!(scroller instanceof HTMLElement)) return;
    const targetDelta = anchor.exact
      ? () => place.delta
      :
        () => Math.max(24, (scroller.clientHeight - el.getBoundingClientRect().height) / 2);
    holdAnchor(scroller, el, targetDelta, () => holdCancelled.current);
  }, [sessionId, items, mounted, allMounted, ensureMounted]);
}
