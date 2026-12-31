import { closeSync, openSync, readSync } from 'node:fs';
import { rec, str } from './json.js';
import type { ScanLine, ScanText } from './types.js';

const MIN_BINARY_CHARS = 1000;
const TEST_CHARS = 1 << 16;

// An image or a PDF. Among so many characters, some look like a key by chance.
function isLongBase64(text: string): boolean {
  if (text.length < MIN_BINARY_CHARS) return false;
  const start = /^data:[^,]{0,200};base64,/.exec(text)?.[0].length ?? 0;
  for (let from = start; from < text.length; from += TEST_CHARS) {
    if (!/^[A-Za-z0-9+/=]*$/.test(text.slice(from, from + TEST_CHARS))) return false;
  }
  return true;
}

/** The strings of a value, decoded: a JSON escape inside a secret would hide it. */
export function stringsIn(value: unknown): string[] {
  const out: string[] = [];
  const queue: unknown[] = [value];
  while (queue.length > 0) {
    const next = queue.pop();
    if (typeof next === 'string') {
      if (!isLongBase64(next)) out.push(next);
    } else if (next !== null && typeof next === 'object') {
      for (const v of Object.values(next).reverse()) queue.push(v);
    }
  }
  return out;
}

export function messageTexts(role: string, content: unknown): ScanText[] {
  const turn = role === 'assistant' ? 'assistant' : 'user';
  const blocks: unknown[] = Array.isArray(content) ? content : [content];
  return blocks
    .map((block): ScanText => {
      const { type, input, content: result } = rec(block);
      if (type === 'tool_use') return { place: 'tool_input', strings: stringsIn(input) };
      if (type === 'tool_result') return { place: 'tool_output', strings: stringsIn(result) };
      return { place: turn, strings: stringsIn(block) };
    })
    .filter(({ strings }) => strings.length > 0);
}

/** Bump it when a connector gives other texts or the scan reads them in another way: every file is scanned again. */
export const SCAN_REVISION = 2;
const FIRST_KEY = `{"scan_revision":${SCAN_REVISION},`;

/** A cache row that starts with the revision, so that the start of the file tells whether its texts are current. */
export function withScanTexts<T extends { scan_texts?: ScanText[] }>(row: T): T & { scan_revision: number } {
  return { scan_revision: SCAN_REVISION, ...row };
}

export function hasScanTexts(cachePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(cachePath, 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(FIRST_KEY.length);
    const read = readSync(fd, head, 0, head.length, 0);
    // A transcript without messages leaves an empty line.
    return head.toString('utf8', 0, read).trim() === '' || head.toString('utf8', 0, read) === FIRST_KEY;
  } finally {
    closeSync(fd);
  }
}

export function textsOfCacheRow(record: unknown): ScanLine | null {
  const row = rec(record);
  const sessionId = str(row.session_id);
  if (!sessionId) return null;
  return {
    sessionId,
    uuid: str(row.uuid) || null,
    ts: str(row.ts) || null,
    forkedFrom: str(row.forked_from_session_id) || null,
    texts: (row.scan_texts as ScanText[] | undefined) ?? [],
  };
}
