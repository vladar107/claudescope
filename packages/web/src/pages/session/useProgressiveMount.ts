import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ThreadItem } from '@claudescope/shared';

const INITIAL_TURNS = 80;
export const CHUNK_TURNS = 50;

const NEAR_FRONTIER_VIEWPORTS = 1.5;

export function mountCountFor(index: number, current: number, total: number): number {
  if (index < current) return current;
  return Math.min(index + CHUNK_TURNS, total);
}

export function useProgressiveMount(items: ThreadItem[]): {
  visibleItems: ThreadItem[];
  allMounted: boolean;
  mounted: number;
  ensureMounted: (uuid: string) => void;
  sentinelRef: (el: HTMLElement | null) => void;
} {
  const total = items.length;
  const [mounted, setMounted] = useState(() => Math.min(INITIAL_TURNS, total));
  const allMounted = mounted >= total;
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);

  const indexByUuid = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((item, i) => map.set(item.uuid, i));
    return map;
  }, [items]);

  const grow = useCallback(
    () => setMounted((c) => Math.min(c + CHUNK_TURNS, total)),
    [total],
  );

  useEffect(() => {
    if (allMounted || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) grow();
      },
      { rootMargin: `${Math.round(NEAR_FRONTIER_VIEWPORTS * 100)}% 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [allMounted, sentinel, grow]);

  useEffect(() => {
    if (allMounted) return;
    const nearFrontier =
      sentinel !== null &&
      sentinel.getBoundingClientRect().top <
        window.innerHeight * (1 + NEAR_FRONTIER_VIEWPORTS);
    if (nearFrontier) {
      const handle = window.requestAnimationFrame(grow);
      return () => window.cancelAnimationFrame(handle);
    }
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(grow, { timeout: 500 });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(grow, 50);
    return () => window.clearTimeout(handle);
  }, [allMounted, mounted, sentinel, grow]);

  const ensureMounted = useCallback(
    (uuid: string) => {
      const index = indexByUuid.get(uuid);
      setMounted((c) =>
        index === undefined ? Math.min(c + CHUNK_TURNS, total) : mountCountFor(index, c, total),
      );
    },
    [indexByUuid, total],
  );

  const visibleItems = useMemo(
    () => (allMounted ? items : items.slice(0, mounted)),
    [items, mounted, allMounted],
  );

  return { visibleItems, allMounted, mounted, ensureMounted, sentinelRef: setSentinel };
}
