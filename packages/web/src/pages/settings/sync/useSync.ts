import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncResponse, SyncStorage } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { describeFailure, type Failure } from './text.js';

const WATCH_MS = 120_000;
const POLL_ACTIVE_MS = 2_000;
const POLL_IDLE_MS = 15_000;

export const ALL_STORAGES = 'all';

export type Direction = 'push' | 'pull';
export type Notice = { text: string; error: boolean };
export type MutateResult<T> = { ok: true; value: T } | { ok: false; failure: Failure };
type Watch = { storage: string; dir: Direction; mark: string; until: number };

function outcomeMark(storage: SyncStorage, dir: Direction): string {
  const s = storage.status;
  return dir === 'push'
    ? `${s.lastPush?.at ?? ''}|${s.lastPushError?.at ?? ''}`
    : `${s.lastPull?.at ?? ''}|${s.lastPullError?.at ?? ''}`;
}

export function canRun(storage: SyncStorage, dir: Direction): boolean {
  return storage.missing.length === 0 && (dir === 'push' || storage.download);
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _, ...rest } = record;
  return rest;
}

export interface SyncState {
  sync: SyncResponse | null;
  loadError: string | null;
  /** The action that runs in each scope: a storage, a project or all storages. */
  busy: Record<string, string>;
  notices: Record<string, Notice>;
  refresh: () => Promise<void>;
  notify: (section: string, notice: Notice | null) => void;
  mutate: <T extends SyncResponse | null>(
    scope: string,
    action: string,
    call: () => Promise<T>,
    done?: string,
  ) => Promise<MutateResult<T>>;
  startRun: (scope: string, dir: Direction) => Promise<void>;
}

export function useSync(settingsRevision: number): SyncState {
  const [sync, setSync] = useState<SyncResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, Notice>>({});
  const [watches, setWatches] = useState<Watch[]>([]);

  const ticketRef = useRef(0);
  const appliedRef = useRef(0);

  const apply = useCallback((ticket: number, res: SyncResponse) => {
    if (ticket <= appliedRef.current) return;
    appliedRef.current = ticket;
    setSync(res);
    setLoadError(null);
  }, []);

  const refresh = useCallback(async () => {
    const ticket = ++ticketRef.current;
    try {
      apply(ticket, await api.getSync());
    } catch (err) {
      if (ticket > appliedRef.current) setLoadError(describeFailure(err).text);
    }
  }, [apply]);

  const notify = useCallback((section: string, notice: Notice | null) => {
    setNotices((all) => (notice ? { ...all, [section]: notice } : without(all, section)));
  }, []);

  const mutate = useCallback(
    async <T extends SyncResponse | null>(
      scope: string,
      action: string,
      call: () => Promise<T>,
      done?: string,
    ): Promise<MutateResult<T>> => {
      const section = `${scope}:${action}`;
      setBusy((all) => ({ ...all, [scope]: action }));
      notify(section, null);
      try {
        const value = await call();
        // The answer is newer than every status that was requested before it came.
        if (value) apply(++ticketRef.current, value);
        if (done) notify(section, { text: done, error: false });
        return { ok: true, value };
      } catch (err) {
        const failure = describeFailure(err);
        notify(section, { text: failure.text, error: true });
        return { ok: false, failure };
      } finally {
        setBusy((all) => without(all, scope));
      }
    },
    [apply, notify],
  );

  const startRun = async (scope: string, dir: Direction) => {
    if (!sync) return;
    const targets = sync.storages.filter((s) => (scope === ALL_STORAGES || s.id === scope) && canRun(s, dir));
    const id = scope === ALL_STORAGES ? undefined : scope;
    const result = await mutate(scope, dir, async () => {
      await (dir === 'push' ? api.syncPush(id) : api.syncPull(id));
      return null;
    });
    if (!result.ok) return;
    const until = Date.now() + WATCH_MS;
    setWatches((all) => [
      ...all,
      ...targets.map((s) => ({ storage: s.id, dir, mark: outcomeMark(s, dir), until })),
    ]);
    void refresh();
  };

  useEffect(() => {
    void refresh();
  }, [refresh, settingsRevision]);

  const active =
    watches.length > 0 ||
    (sync?.storages.some((s) => s.status.running.push || s.status.running.pull || s.status.running.purge) ??
      false);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let inFlight = false;
    const delay = active ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    const tick = async () => {
      if (document.hidden) return;
      inFlight = true;
      await refresh();
      inFlight = false;
      if (!cancelled) timer = window.setTimeout(() => void tick(), delay);
    };
    const onVisibility = () => {
      if (!document.hidden && !inFlight) {
        window.clearTimeout(timer);
        void tick();
      }
    };
    timer = window.setTimeout(() => void tick(), delay);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh, active]);

  useEffect(() => {
    if (watches.length === 0) return;
    const pending = watches.filter((w) => {
      const storage = sync?.storages.find((s) => s.id === w.storage);
      return storage !== undefined && outcomeMark(storage, w.dir) === w.mark && w.until > Date.now();
    });
    if (pending.length < watches.length) {
      setWatches(pending);
      return;
    }
    const next = Math.min(...watches.map((w) => w.until));
    const t = window.setTimeout(
      () => setWatches((all) => all.filter((w) => w.until > Date.now())),
      Math.max(0, next - Date.now()) + 1,
    );
    return () => window.clearTimeout(t);
  }, [sync, watches]);

  return { sync, loadError, busy, notices, refresh, notify, mutate, startRun };
}
