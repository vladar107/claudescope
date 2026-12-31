import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bumpMtime } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-helpers-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const mtime = (path: string): number => statSync(path).mtimeMs;

function writeAt(path: string, seconds: number): void {
  writeFileSync(path, 'x');
  utimesSync(path, seconds, seconds);
}

describe('bumpMtime', () => {
  it('moves a file written long after the import forward', () => {
    const path = join(work, 'late.jsonl');
    writeAt(path, Date.now() / 1000 + 3600.9);
    const before = mtime(path);
    bumpMtime(path);
    expect(mtime(path)).toBeGreaterThan(before);
  });

  it('never repeats or goes back to an earlier bump when the file is rewritten in between', () => {
    const path = join(work, 'rewritten.jsonl');
    const written = Date.now() / 1000;
    let last = 0;
    for (const offset of [0, 0, -60, 7200, 0]) {
      writeAt(path, written + offset);
      for (let i = 0; i < 2; i++) {
        const floor = Math.max(last, mtime(path));
        bumpMtime(path);
        last = mtime(path);
        expect(last).toBeGreaterThan(floor);
      }
    }
  });
});
