const REDERIVE_FLOOR_MS = 1000;
const RUNS_CACHE_MAX_AGE_MS = 10_000;
const LOAD_WAIT_MS = 700;
const STALE_MAX_AGE_MS = 60_000;
const RELOAD_PAUSE_FACTOR = 5;

export type OnError = (sessionId: string, err: unknown) => void;

export interface Derivation<T> {
  value: T;
  fingerprint: string;
  /** Recency decides whether a subagent runs, so such a value ages although no file changed. */
  ages: boolean;
}

export interface RunningRead<T> {
  /** Earlier than now if another request started the read. */
  startedMs: number;
  derivation: Promise<Derivation<T>>;
}

interface CacheEntry<T> extends Derivation<T> {
  derivedAtMs: number;
  rereadAtMs: number;
}

// Reading gigabytes of transcripts takes seconds. A request then answers with the last known value,
// the read goes on, and a later poll gets its result from here.
export class DerivedCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly loading = new Map<string, Promise<T>>();

  constructor(
    private readonly maxEntries: number,
    private readonly unknown: T,
    private readonly waitForRead = false,
  ) {}

  async get(
    { id, fingerprint }: { id: string; fingerprint: string },
    nowMs: number,
    windowMs: number,
    load: () => RunningRead<T>,
    onError: OnError,
  ): Promise<T> {
    const key = `${windowMs}:${id}`;
    const hit = this.entries.get(key);
    const age = hit ? nowMs - hit.derivedAtMs : -1;
    if (hit && age >= 0) {
      if (nowMs < hit.rereadAtMs) return hit.value;
      if (hit.fingerprint === fingerprint && (!hit.ages || age <= RUNS_CACHE_MAX_AGE_MS)) return hit.value;
    }
    let running = this.loading.get(key);
    if (!running) {
      running = this.read(key, id, nowMs, load, onError).finally(() => this.loading.delete(key));
      this.loading.set(key, running);
    }
    if (this.waitForRead) return running;
    const lastKnown = hit && age <= STALE_MAX_AGE_MS ? hit.value : this.unknown;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(lastKnown), LOAD_WAIT_MS);
    });
    return Promise.race([running, waited]).finally(() => clearTimeout(timer));
  }

  retain(ids: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) if (!ids.has(key.slice(key.indexOf(':') + 1))) this.entries.delete(key);
  }

  private pauseAfter(tookMs: number, failed: boolean): number {
    const floorMs = failed ? 0 : REDERIVE_FLOOR_MS;
    if (this.waitForRead) return floorMs;
    return Math.min(STALE_MAX_AGE_MS, Math.max(floorMs, tookMs * RELOAD_PAUSE_FACTOR));
  }

  // A failure is cached too, or every poll would repeat a slow read that fails.
  private async read(
    key: string,
    id: string,
    nowMs: number,
    load: () => RunningRead<T>,
    onError: OnError,
  ): Promise<T> {
    const { startedMs, derivation: loading } = load();
    let failed = false;
    const derivation = await loading.catch((err: unknown): Derivation<T> => {
      failed = true;
      onError(id, err);
      return { value: this.unknown, fingerprint: '', ages: false };
    });
    this.entries.delete(key);
    const endedMs = Date.now();
    const pauseEndMs = endedMs + this.pauseAfter(endedMs - startedMs, failed);
    const rereadAtMs = failed ? pauseEndMs : Math.min(pauseEndMs, nowMs + STALE_MAX_AGE_MS);
    this.entries.set(key, { ...derivation, derivedAtMs: nowMs, rereadAtMs });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
    return derivation.value;
  }
}
