import { createHash } from 'node:crypto';
import { statSync, utimesSync } from 'node:fs';
import type { FakeRequest, FakeS3 } from './fake-s3.js';

export const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

export const ts = (s: number) => `2026-01-01T10:00:${String(s).padStart(2, '0')}.000Z`;
export const at = (s: number) => `2026-08-01T09:00:${String(s).padStart(2, '0')}.000Z`;

export const a2ux = (agentEvent: unknown, sec: number) => ({
  kind: 'SessionA2uxEvent',
  event: { state: 'IN_PROGRESS', agentEvent },
  timestampMs: Date.UTC(2026, 0, 1, 10, 0, sec),
});

let mtimeTick = 0;
export const bumpMtime = (path: string): void => {
  // Later than the file, which may be newer than the last tick, and than every earlier bump.
  mtimeTick = Math.max(mtimeTick, Math.floor(statSync(path).mtimeMs / 1000)) + 2;
  utimesSync(path, mtimeTick, mtimeTick);
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await sleep(10);
  if (!cond()) throw new Error('condition never held');
}

export function hold(fake: FakeS3, match: (r: FakeRequest) => boolean): { held: () => boolean; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  fake.onRequest = (r) => {
    if (held || !match(r)) return;
    held = true;
    return gate;
  };
  return {
    held: () => held,
    release: () => {
      fake.onRequest = undefined;
      release();
    },
  };
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
