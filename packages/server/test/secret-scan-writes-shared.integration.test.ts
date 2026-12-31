import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';
import { jsonl } from './helpers.js';
import { writeMirrorMachine } from './mirror-fixture.js';
import {
  app, changing, file, M1, prompt, put, tryEveryWrite, useScanWorlds, work, world, writeTwoSessions,
} from './secret-scan-fixture.js';

vi.setConfig({ testTimeout: 600_000 });
useScanWorlds();
beforeEach(writeTwoSessions);

describe('a pass that stops at any write', () => {
  it('when it takes a session from the copy of another machine', () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    put(file('s', M1), [prompt('s', 's-1', githubToken(3)), prompt('s', 's-2', anthropicKey(3)), prompt('r', 'r-1', githubToken(4))]);
    return tryEveryWrite(changing(() => put(file('s'), [prompt('s', 's-1', githubToken(3))])));
  });

  it('when it only scans', () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const files = [file('a'), file('b')].map((path) => ({ path, content: readFileSync(path, 'utf8'), mtime: statSync(path).mtime }));
    return tryEveryWrite(async () => {
      for (const { path } of files) writeFileSync(path, jsonl([prompt('a', 'a-0')]));
      await app.reindex();
      // Loaded, but not scanned.
      world.broken = githubToken().slice(0, 4);
      for (const { path, content, mtime } of files) {
        writeFileSync(path, content);
        utimesSync(path, mtime, mtime);
      }
      await app.reindex();
      world.broken = null;
      now += 24 * 3_600_000;
      expect(await app.rows('SELECT * FROM secret_findings')).toEqual([]);
    });
  });
});
