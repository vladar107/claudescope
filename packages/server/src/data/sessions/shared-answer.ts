const MAX_BUILDS = 2;

interface SharedBuild {
  answer: Promise<Buffer[]>;
  clients: number;
  stop: AbortController;
}

const shared = new Map<string, SharedBuild>();
const waiting: (() => void)[] = [];
let building = 0;

async function inTurn<T>(build: () => Promise<T>): Promise<T> {
  if (building < MAX_BUILDS) building += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await build();
  } finally {
    // A finished build hands its place to the next one, so that no new request can take it first.
    const next = waiting.shift();
    if (next) next();
    else building -= 1;
  }
}

function forget(key: string, entry: SharedBuild): void {
  if (shared.get(key) === entry) shared.delete(key);
}

function start(key: string, build: (signal: AbortSignal) => Promise<Buffer[]>): SharedBuild {
  const stop = new AbortController();
  const answer = inTurn(async () => {
    stop.signal.throwIfAborted();
    return build(stop.signal);
  });
  const entry: SharedBuild = { answer, clients: 0, stop };
  shared.set(key, entry);
  answer.catch(() => forget(key, entry));
  return entry;
}

/**
 * Requests with the same key that overlap get the bytes of one build, also while an earlier client
 * still receives them. At most MAX_BUILDS run at a time and the others wait in order. `clientDone`
 * aborts when the client's response has closed: with the last one a build that still runs stops, and
 * the bytes are let go.
 */
export function sharedAnswer(
  key: string,
  clientDone: AbortSignal,
  build: (signal: AbortSignal) => Promise<Buffer[]>,
): Promise<Buffer[]> {
  const entry = shared.get(key) ?? start(key, build);
  entry.clients += 1;
  const leave = (): void => {
    entry.clients -= 1;
    if (entry.clients > 0) return;
    entry.stop.abort();
    forget(key, entry);
  };
  if (clientDone.aborted) leave();
  else clientDone.addEventListener('abort', leave, { once: true });
  return entry.answer;
}
