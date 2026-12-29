// PROTOTYPE (CLA-70, PROTO_TAIL=1): read only the lines appended to a transcript since its last load.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from '../../config.js';

const GUARD_BYTES = 4096;
const MAX_TAIL_BYTES = 64 * 1024 * 1024;
const NEWLINE = 0x0a;
const TAIL_DIR = join(CLAUDESCOPE_HOME, 'cache', 'tail');

interface TailState {
  /** Everything before this offset is indexed, and it is the start of a line. */
  offset: number;
  /** Hash of the bytes before the offset: a file that was rewritten is read in full. */
  guard: string;
}

const states = new Map<string, TailState>();

function readRange(path: string, from: number, to: number): Buffer {
  const out = Buffer.allocUnsafe(Math.max(0, to - from));
  const fd = openSync(path, 'r');
  try {
    let done = 0;
    while (done < out.length) {
      const n = readSync(fd, out, done, out.length - done, from + done);
      if (n === 0) break;
      done += n;
    }
    return out.subarray(0, done);
  } finally {
    closeSync(fd);
  }
}

const guardOf = (path: string, offset: number): string =>
  createHash('sha1').update(readRange(path, Math.max(0, offset - GUARD_BYTES), offset)).digest('hex');

/** After a full load: remember where the last complete line ended. */
export function rememberFullLoad(path: string, size: number): void {
  const from = Math.max(0, size - MAX_TAIL_BYTES);
  const end = readRange(path, from, size);
  const lastNewline = end.lastIndexOf(NEWLINE);
  if (lastNewline === -1) {
    states.delete(path);
    return;
  }
  const offset = from + lastNewline + 1;
  states.set(path, { offset, guard: guardOf(path, offset) });
}

export interface Tail {
  /** Absent when no complete line was added. */
  readPath?: string;
  commit(): void;
}

export function tailOf(path: string, size: number): Tail | null {
  const state = states.get(path);
  if (!state || size <= state.offset || size - state.offset > MAX_TAIL_BYTES) return null;
  if (guardOf(path, state.offset) !== state.guard) return null;
  const added = readRange(path, state.offset, size);
  const lastNewline = added.lastIndexOf(NEWLINE);
  if (lastNewline === -1) return { commit: () => {} };
  const offset = state.offset + lastNewline + 1;
  ensureStateDir(join(CLAUDESCOPE_HOME, 'cache'));
  ensureStateDir(TAIL_DIR);
  const readPath = join(TAIL_DIR, `${createHash('sha1').update(path).digest('hex')}.ndjson`);
  writeFileSync(readPath, added.subarray(0, lastNewline + 1), { mode: STATE_FILE_MODE });
  return {
    readPath,
    commit: () => {
      rmSync(readPath, { force: true });
      states.set(path, { offset, guard: guardOf(path, offset) });
    },
  };
}

export function forgetTail(path: string): void {
  states.delete(path);
}
