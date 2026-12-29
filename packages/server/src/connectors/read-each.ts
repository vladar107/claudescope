import { setImmediate as nextTurn } from 'node:timers/promises';

// The readers behind it are synchronous, so the pause before each file is the only moment at which
// the server can notice that the client of a load has left.
export async function readEach<T>(
  paths: Iterable<string>,
  signal: AbortSignal | undefined,
  read: (path: string) => T,
): Promise<T[]> {
  const out: T[] = [];
  for (const path of paths) {
    if (signal) {
      await nextTurn();
      signal.throwIfAborted();
    }
    out.push(read(path));
  }
  return out;
}
