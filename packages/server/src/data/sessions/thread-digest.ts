import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ThreadItem } from '@claudescope/shared';

// Turns that a session still changes are mostly the last ones. An older one that changes, such as a
// call that gets its result late, costs one load of the whole thread.
const UNSETTLED_TURNS = 20;
const PAUSE_CHARS = 4 << 20;

const mark = (turns: number, digest: string): string => `${turns}:${digest}`;

export interface SettledTurns {
  /** Names the thread without its last turns. */
  settled: string;
  /** How many of the thread's first turns `known` names, 0 when they have changed. */
  unchanged: number;
}

export async function settledTurns(
  thread: ThreadItem[],
  known: string | undefined,
  signal: AbortSignal | undefined,
): Promise<SettledTurns> {
  const end = Math.max(0, thread.length - UNSETTLED_TURNS);
  const knownTurns = known === undefined ? 0 : Number.parseInt(known, 10);
  const hash = createHash('sha256');
  let settled = mark(0, '');
  let unchanged = 0;
  let chars = 0;
  for (let turns = 1; turns <= Math.max(end, Math.min(knownTurns || 0, thread.length)); turns++) {
    const text = JSON.stringify(thread[turns - 1]);
    hash.update(text);
    if (turns === end) settled = mark(turns, hash.copy().digest('hex'));
    if (turns === knownTurns && mark(turns, hash.copy().digest('hex')) === known) unchanged = turns;
    chars += text.length;
    if (chars < PAUSE_CHARS) continue;
    chars = 0;
    await nextTurn();
    signal?.throwIfAborted();
  }
  return { settled, unchanged };
}

export async function threadDigest(thread: ThreadItem[], signal: AbortSignal | undefined): Promise<string> {
  const hash = createHash('sha256');
  let chars = 0;
  for (const item of thread) {
    const text = JSON.stringify(item);
    hash.update(text);
    chars += text.length;
    if (chars < PAUSE_CHARS) continue;
    chars = 0;
    await nextTurn();
  }
  await nextTurn();
  signal?.throwIfAborted();
  return hash.digest('hex');
}
