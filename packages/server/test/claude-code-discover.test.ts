import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeCodeConnector } from '../src/connectors/claude-code/claude-code.js';
import { sleep } from './helpers.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), statSync: vi.fn(actual.statSync) };
});
const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

const MINUTE = 60_000;
const work = mkdtempSync(join(tmpdir(), 'claudescope-cc-discover-'));
let worlds = 0;
let root = '';

const inRoot = (...parts: string[]): string => join(root, ...parts);
function put(path: string, content = '{}\n'): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const walk = (path = root, unreadable?: (path: string) => void): string[] =>
  claudeCodeConnector.discover({ name: 'projects', path }, unreadable).map((f) => f.path).sort();
const reportedBy = (path = root): string[] => {
  const reported: string[] = [];
  walk(path, (p) => reported.push(p));
  return reported;
};
const directoriesReadBy = (action: () => void): string[] => {
  vi.mocked(readdirSync).mockClear();
  action();
  return vi.mocked(readdirSync).mock.calls.map(([dir]) => String(dir)).sort();
};
const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms);

/** Walks when the last change is long ago, so the next walk may reuse what this one read. */
async function settle(): Promise<void> {
  // The next change must get another time than the last one, also where the file system's clock is coarse.
  await sleep(50);
  later(MINUTE);
  walk();
}

/** A file system on which no directory ever gets a new time. */
function freezeDirectoryTimes(at: number): void {
  vi.mocked(statSync).mockImplementation(((path: string, options?: undefined) => {
    const st = actual.statSync(path, options);
    if (st.isDirectory()) Object.assign(st, { mtimeMs: at, ctimeMs: at, mtime: new Date(at), ctime: new Date(at) });
    return st;
  }) as typeof statSync);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = join(work, `w${++worlds}`);
  put(inRoot('proj', 'a.jsonl'));
  put(inRoot('proj', 'a', 'subagents', 'agent-1.jsonl'));
  put(inRoot('proj', 'notes.txt'));
});
afterEach(() => {
  vi.mocked(readdirSync).mockReset().mockImplementation(actual.readdirSync);
  vi.mocked(statSync).mockReset().mockImplementation(actual.statSync);
  vi.useRealTimers();
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('Claude Code transcript discovery', () => {
  it('does not read a settled tree again, and still reports a transcript that grew in it', async () => {
    await settle();
    appendFileSync(inRoot('proj', 'a.jsonl'), '{"more":1}\n');
    utimesSync(inRoot('proj', 'a.jsonl'), 5000.5, 5000.5);

    let found: { path: string; size: number; mtimeMs: number }[] = [];
    expect(directoriesReadBy(() => (found = claudeCodeConnector.discover({ name: 'projects', path: root })))).toEqual([]);
    expect(found).toHaveLength(2);
    expect(found).toContainEqual({ path: inRoot('proj', 'a.jsonl'), size: 14, mtimeMs: 5_000_500 });
  });

  it.each<[string, string, () => void, string[]]>([
    ['a file is added', 'proj/a/subagents', () => put(inRoot('proj', 'a', 'subagents', 'agent-2.jsonl')),
      ['proj/a.jsonl', 'proj/a/subagents/agent-1.jsonl', 'proj/a/subagents/agent-2.jsonl']],
    ['a file is removed', 'proj/a/subagents', () => rmSync(inRoot('proj', 'a', 'subagents', 'agent-1.jsonl')), ['proj/a.jsonl']],
    ['a file is renamed', 'proj', () => renameSync(inRoot('proj', 'a.jsonl'), inRoot('proj', 'b.jsonl')),
      ['proj/a/subagents/agent-1.jsonl', 'proj/b.jsonl']],
    ['a directory is added', 'proj', () => put(inRoot('proj', 'b', 'subagents', 'agent-2.jsonl')),
      ['proj/a.jsonl', 'proj/a/subagents/agent-1.jsonl', 'proj/b/subagents/agent-2.jsonl']],
    ['a directory is removed', 'proj/a', () => rmSync(inRoot('proj', 'a', 'subagents'), { recursive: true }), ['proj/a.jsonl']],
    ['a directory is renamed', 'proj', () => renameSync(inRoot('proj', 'a'), inRoot('proj', 'b')),
      ['proj/a.jsonl', 'proj/b/subagents/agent-1.jsonl']],
  ])('sees that %s, also when the time of its directory was set back', async (_, changedDir, change, expected) => {
    const dir = inRoot(...changedDir.split('/'));
    utimesSync(dir, 1000, 1000);
    await settle();
    change();
    utimesSync(dir, 1000, 1000);
    expect(walk()).toEqual(expected.map((p) => inRoot(...p.split('/'))).sort());
  });

  it('sees that another directory took the place of a known one', async () => {
    const [dir, other] = [inRoot('proj', 'a', 'subagents'), join(work, `other-${worlds}`)];
    put(join(other, 'agent-9.jsonl'));
    for (const d of [dir, other]) utimesSync(d, 1000, 1000);
    await settle();
    rmSync(dir, { recursive: true });
    renameSync(other, dir);
    utimesSync(dir, 1000, 1000);
    expect(walk()).toEqual([inRoot('proj', 'a.jsonl'), join(dir, 'agent-9.jsonl')].sort());
  });

  it('sees a file added right after a walk that the time of the directory does not show', () => {
    const changedAt = Date.now();
    freezeDirectoryTimes(changedAt);
    vi.setSystemTime(changedAt + 5);
    walk();
    put(inRoot('proj', 'late.jsonl'));
    // By now the directory is settled, but it was not when it was read.
    later(MINUTE);
    expect(walk()).toContain(inRoot('proj', 'late.jsonl'));
  });

  it('sees a new file within 10 minutes where directories never get a new time', () => {
    freezeDirectoryTimes(Date.now() - 24 * 60 * MINUTE);
    walk();
    put(inRoot('proj', 'late.jsonl'));
    // Walks in between must not put it off.
    for (let i = 0; i < 9; i++) {
      later(MINUTE);
      walk();
    }
    later(MINUTE);
    expect(walk()).toContain(inRoot('proj', 'late.jsonl'));
  });

  it('sees a directory again after a walk could not read it, though the directory did not change', async () => {
    const dir = inRoot('proj', 'a', 'subagents');
    await sleep(50);
    later(MINUTE);
    vi.mocked(readdirSync).mockImplementation(((path: string, options: { withFileTypes: true }): Dirent[] => {
      if (path === dir) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return actual.readdirSync(path, options);
    }) as unknown as typeof readdirSync);
    expect(walk()).toEqual([inRoot('proj', 'a.jsonl')]);
    expect(reportedBy()).toEqual([dir]);
    vi.mocked(readdirSync).mockImplementation(actual.readdirSync);
    expect(walk()).toContain(join(dir, 'agent-1.jsonl'));
    expect(reportedBy()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a known directory, and leaves it out, while it is not readable', async () => {
    const dir = inRoot('proj', 'a', 'subagents');
    await settle();
    chmodSync(dir, 0o000);
    try {
      expect(walk()).toEqual([inRoot('proj', 'a.jsonl')]);
      // Also when an earlier walk has reported it.
      expect([reportedBy(), reportedBy()]).toEqual([[dir], [dir]]);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(walk()).toContain(join(dir, 'agent-1.jsonl'));
  });

  it('finds nothing in a missing root until it is there', async () => {
    await settle();
    renameSync(root, `${root}-away`);
    expect(walk()).toEqual([]);
    expect(reportedBy()).toEqual([]);
    renameSync(`${root}-away`, root);
    expect(walk()).toHaveLength(2);
  });

  it('keeps two roots apart, also when one holds the other', async () => {
    const nested = inRoot('proj', 'a');
    await settle();
    walk(nested);
    const reads = directoriesReadBy(() => {
      expect(walk()).toHaveLength(2);
      expect(walk(nested)).toEqual([join(nested, 'subagents', 'agent-1.jsonl')]);
    });
    expect(reads).toEqual([]);

    put(join(nested, 'subagents', 'agent-2.jsonl'));
    expect(walk()).toHaveLength(3);
    expect(walk(nested)).toHaveLength(2);
  });
});
