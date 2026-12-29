import { setImmediate as nextTurn } from 'node:timers/promises';
import type {
  SessionDetailResponse,
  SessionPageResponse,
  SubagentThreadsResponse,
  ThreadItem,
} from '@claudescope/shared';

const CHUNK_CHARS = 4 << 20;

const whole = (value: unknown): string[] => [JSON.stringify(value)];

function* arrayParts<T>(list: readonly T[], partsOf: (item: T) => Iterable<string>): Generator<string> {
  yield '[';
  for (const [i, item] of list.entries()) {
    if (i > 0) yield ',';
    yield* partsOf(item);
  }
  yield ']';
}

type PartsOf<T> = { [K in keyof T]?: (value: NonNullable<T[K]>) => Iterable<string> };

/** The text of `JSON.stringify(object)`, with the fields in `split` in parts. */
function* objectParts<T extends object>(object: T, split: PartsOf<T>): Generator<string> {
  let before = '{';
  for (const key of Object.keys(object) as (keyof T & string)[]) {
    const value = object[key];
    if (value === undefined) continue;
    yield `${before}${JSON.stringify(key)}:`;
    before = ',';
    yield* value !== null && split[key] ? split[key](value) : whole(value);
  }
  yield before === '{' ? '{}' : '}';
}

const threadParts = (thread: ThreadItem[]): Iterable<string> => arrayParts(thread, whole);

const runParts = (runs: { thread?: ThreadItem[] }[]): Iterable<string> =>
  arrayParts(runs, (run) => objectParts(run, { thread: threadParts }));

/**
 * The bytes of `JSON.stringify(answer)`, made one thread item at a time: the whole answer can exceed
 * Node's longest string, and one call for all of it stops every other request for seconds.
 */
export function answerChunks(
  answer: SessionDetailResponse | SessionPageResponse,
  signal: AbortSignal,
): Promise<Buffer[]> {
  return chunksOf(objectParts(answer, { thread: threadParts, subagents: runParts }), signal);
}

export function threadsAnswerChunks(answer: SubagentThreadsResponse, signal: AbortSignal): Promise<Buffer[]> {
  return chunksOf(objectParts(answer, { runs: runParts }), signal);
}

async function chunksOf(answerParts: Iterable<string>, signal: AbortSignal): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  let parts: string[] = [];
  let chars = 0;
  for (const part of answerParts) {
    parts.push(part);
    chars += part.length;
    if (chars < CHUNK_CHARS) continue;
    chunks.push(Buffer.from(parts.join('')));
    parts = [];
    chars = 0;
    await nextTurn();
    signal.throwIfAborted();
  }
  if (parts.length > 0) chunks.push(Buffer.from(parts.join('')));
  return chunks;
}
