import { useEffect, useRef } from 'react';
import { api, ApiError } from '../../api/client.js';

const LIVE_POLL_MS = 2000;
const LIVE_WINDOW_MS = 3 * 60_000;
const LIVE_ERROR_POLL_MS = 5000;

export function useLiveSession({
  sessionId,
  active,
  refreshSilently,
}: {
  sessionId: string | undefined;
  active: boolean;
  refreshSilently: () => Promise<boolean>;
}): void {
  const refreshRef = useRef(refreshSilently);
  refreshRef.current = refreshSilently;

  useEffect(() => {
    if (!sessionId || !active) return;
    let cancelled = false;
    let timer: number | undefined;
    let lastFingerprint: string | null = null;
    let inFlight = false;

    const schedule = (ms: number) => {
      timer = window.setTimeout(() => void tick(), ms);
    };

    const tick = async () => {
      if (cancelled || inFlight) return;
      if (document.hidden) return;
      inFlight = true;
      try {
        const fp = await api.sessionFingerprint(sessionId);
        if (cancelled) return;
        if (lastFingerprint === null) {
          lastFingerprint = fp.fingerprint;
        } else if (fp.fingerprint !== lastFingerprint) {
          if (await refreshRef.current()) lastFingerprint = fp.fingerprint;
        }
        if (cancelled) return;
        if (Date.now() - fp.lastModifiedMs <= LIVE_WINDOW_MS) schedule(LIVE_POLL_MS);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) return;
        schedule(LIVE_ERROR_POLL_MS);
      } finally {
        inFlight = false;
      }
    };

    const kick = () => {
      if (cancelled || document.hidden || inFlight) return;
      window.clearTimeout(timer);
      void tick();
    };
    const onVisibility = () => {
      if (!document.hidden) kick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', kick);
    void tick();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', kick);
    };
  }, [sessionId, active]);
}

const STICK_BOTTOM_PX = 100;
const BOTTOM_HOLD_MS = 1200;

export function isNearBottom(scroller: HTMLElement): boolean {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= STICK_BOTTOM_PX;
}

export function holdBottom(scroller: HTMLElement, isCancelled: () => boolean): void {
  const start = performance.now();
  let expected: number | null = null;
  const step = () => {
    if (isCancelled()) return;
    if (expected !== null && Math.abs(scroller.scrollTop - expected) > 1) return;
    const target = scroller.scrollHeight - scroller.clientHeight;
    if (Math.abs(scroller.scrollTop - target) > 1) scroller.scrollTop = target;
    expected = scroller.scrollTop;
    if (performance.now() - start < BOTTOM_HOLD_MS) requestAnimationFrame(step);
  };
  step();
}
