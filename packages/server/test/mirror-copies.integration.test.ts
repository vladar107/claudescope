import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jsonl, sleep } from './helpers.js';
import {
  SYNCED_AGENTS,
  mirrorRoot,
  rows,
  sandboxEnv,
  withThrowingDiscover,
  writeAgentSession,
  writeCodexSubagentPair,
  writeMirrorMachine,
} from './mirror-fixture.js';

const box = sandboxEnv('claudescope-mirror-copies-');

const { rebuildIndex, reindex } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { localMachine } = await import('../src/machine.js');

const FIRST = box.mirrorDir;
const MIRRORS = join(box.home, 'mirrors');
const SECOND = join(MIRRORS, '0a1b2c3d');
const M1 = randomUUID();
const M2 = randomUUID();
const T0 = Date.parse('2026-06-02T10:00:00.000Z') / 1000;
const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

afterAll(async () => {
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

beforeEach(() => {
  for (const mirror of [FIRST, SECOND]) writeMirrorMachine(mirror, M1);
});

const locked: string[] = [];
afterEach(async () => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
  rmSync(FIRST, { recursive: true, force: true });
  rmSync(MIRRORS, { recursive: true, force: true });
  await reindex();
  expect(await rows('SELECT id FROM sessions')).toEqual([]);
});

function lock(dir: string): () => void {
  chmodSync(dir, 0);
  locked.push(dir);
  return () => {
    chmodSync(dir, 0o700);
    locked.splice(locked.indexOf(dir), 1);
  };
}

/** A Claude Code session with `turns` answers of 100 input tokens. The text gives each copy its own size. */
function writeCopy(mirror: string, id: string, opts: { turns: number; at: number; text?: string; machine?: string }): string {
  const root = mirrorRoot(mirror, opts.machine ?? M1, 'claude-code');
  const file = writeAgentSession('claude-code', root, { sessionId: id, prompt: opts.text ?? 'prompt' });
  for (let n = 2; n <= opts.turns; n++) {
    appendFileSync(
      file,
      jsonl([
        {
          sessionId: id,
          cwd: '/tmp/mirrorproj',
          isSidechain: false,
          type: 'assistant',
          uuid: `${id}-a${n}`,
          parentUuid: `${id}-a${n - 1}`,
          timestamp: new Date(Date.UTC(2026, 5, 1, 10, 1, n)).toISOString(),
          message: {
            id: `msg-${id}-${n}`,
            role: 'assistant',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'more' }],
            usage: { input_tokens: 100, output_tokens: 50 },
          },
        },
      ]),
    );
  }
  utimesSync(file, opts.at, opts.at);
  return file;
}

/** Copies all that FIRST has, with equal times. cpSync on Node 22 can miss the time by a millisecond. */
function copyToSecond(): void {
  cpSync(join(FIRST, M1), join(SECOND, M1), { recursive: true });
  for (const mirror of [FIRST, SECOND]) {
    for (const e of readdirSync(join(mirror, M1), { recursive: true, withFileTypes: true })) {
      utimesSync(join(e.parentPath, e.name), T0, T0);
    }
  }
}

const indexedFiles = async (id: string): Promise<string[]> =>
  (await rows(`SELECT DISTINCT file_path FROM events WHERE session_id = '${id}' ORDER BY 1`)).map((r) => String(r.file_path));

async function inputTokens(id: string): Promise<number> {
  const [session] = await rows(`SELECT input_tokens FROM sessions WHERE id = '${id}'`);
  const [events] = await rows(
    `SELECT sum(input_tokens) FILTER (WHERE usage_canonical) AS n FROM events WHERE session_id = '${id}'`,
  );
  expect(Number(events!.n)).toBe(Number(session!.input_tokens));
  return Number(session!.input_tokens);
}

async function dump(): Promise<unknown> {
  return {
    files: await rows('SELECT * EXCLUDE (indexed_at) FROM files ORDER BY path'),
    sessions: await rows('SELECT * FROM sessions ORDER BY id'),
    machines: await rows('SELECT id, name, is_local FROM machines ORDER BY id'),
    events: await rows(
      `SELECT session_id, uuid, file_path, type, input_tokens, output_tokens, cost_usd, usage_canonical
         FROM events ORDER BY session_id, uuid, file_path`,
    ),
  };
}

async function expectLikeRebuild(): Promise<void> {
  await reindex();
  const incremental = await dump();
  await rebuildIndex();
  expect(await dump()).toEqual(incremental);
}

describe('one file of a machine in the mirrors of two storages', () => {
  it('counts once for every agent', async () => {
    for (const agent of SYNCED_AGENTS) {
      writeAgentSession(agent, mirrorRoot(FIRST, M1, agent), { sessionId: `twice-${agent}`, prompt: `title of ${agent}` });
    }
    writeCodexSubagentPair(mirrorRoot(FIRST, M1, 'codex'), { parentId: 'twice-parent', childId: 'twice-child' });
    copyToSecond();
    await reindex();
    const twice = await dump();
    rmSync(SECOND, { recursive: true });
    await expectLikeRebuild();
    // Not even the paths differ, as the default storage wins a tie.
    expect(twice).toEqual(await dump());
    expect(await rows('SELECT count(*) AS n FROM sessions')).toEqual([{ n: SYNCED_AGENTS.length + 1 }]);
  });

  const PICKS = [
    ['the newer one, although it is shorter and not in the default storage', { turns: 3, at: T0 }, { turns: 1, at: T0 + 60 }, 'second'],
    ['the newer one in the default storage', { turns: 1, at: T0 + 60 }, { turns: 3, at: T0 }, 'first'],
    ['the longer one of two with one time', { turns: 1, at: T0 }, { turns: 2, at: T0 }, 'second'],
    ['the longer one in the default storage', { turns: 2, at: T0 }, { turns: 1, at: T0 }, 'first'],
    ['the one in the default storage when time and size are equal', { turns: 1, at: T0, text: 'aaaa' }, { turns: 1, at: T0, text: 'bbbb' }, 'first'],
  ] as const;

  it('is the newer one, then the longer one, then the one in the default storage', async () => {
    const paths = PICKS.map(([, first, second], i) => ({
      first: writeCopy(FIRST, `pick${i}`, first),
      second: writeCopy(SECOND, `pick${i}`, second),
    }));
    await reindex();
    for (const [i, [which, first, second, wins]] of PICKS.entries()) {
      const winner = paths[i]![wins];
      expect(await indexedFiles(`pick${i}`), which).toEqual([winner]);
      expect(await inputTokens(`pick${i}`), which).toBe(100 * (wins === 'first' ? first : second).turns);
      expect(await rows(`SELECT path FROM files WHERE path LIKE '%pick${i}.jsonl'`), which).toEqual([{ path: winner }]);
    }
    await expectLikeRebuild();
  });

  it.each([
    ['FreeHand', 'freehand'],
    ['Grok', 'grok'],
  ] as const)('is the newer one of a %s session, although the older one was downloaded later', async (_, agent) => {
    const write = (mirror: string, at: number, prompt: string): string => {
      const file = writeAgentSession(agent, mirrorRoot(mirror, M1, agent), { sessionId: `later-${agent}`, prompt });
      const dir = agent === 'freehand' ? dirname(dirname(file)) : dirname(file);
      if (agent === 'freehand') writeFileSync(join(dir, 'log', 'outputs', 't001_c1.txt'), 'out');
      // A download gives the files the times of the source. Directories get the time of the download.
      for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (e.isFile()) utimesSync(join(e.parentPath, e.name), at, at);
      }
      return file;
    };
    const newer = write(FIRST, T0 + 60, 'the newer prompt');
    await sleep(20);
    write(SECOND, T0, 'the older prompt');
    await reindex();
    expect(await indexedFiles(`later-${agent}`)).toEqual([newer]);
    expect(await rows(`SELECT title FROM sessions WHERE id = 'later-${agent}'`)).toEqual([{ title: 'the newer prompt' }]);
  });

  it('changes when the other one becomes newer, and back', async () => {
    const first = writeCopy(FIRST, 'swap', { turns: 2, at: T0 });
    writeCopy(SECOND, 'swap', { turns: 1, at: T0 - 60 });
    await reindex();
    expect(await inputTokens('swap')).toBe(200);

    const second = writeCopy(SECOND, 'swap', { turns: 3, at: T0 + 60 });
    await expectLikeRebuild();
    expect(await indexedFiles('swap')).toEqual([second]);
    expect(await inputTokens('swap')).toBe(300);

    writeCopy(FIRST, 'swap', { turns: 4, at: T0 + 120 });
    await expectLikeRebuild();
    expect(await indexedFiles('swap')).toEqual([first]);
    expect(await inputTokens('swap')).toBe(400);
  });

  it('is replaced by the other one when it is removed, whichever it was', async () => {
    const first = writeCopy(FIRST, 'gone', { turns: 1, at: T0 });
    const second = writeCopy(SECOND, 'gone', { turns: 2, at: T0 + 60 });
    await reindex();
    expect(await indexedFiles('gone')).toEqual([second]);

    rmSync(second);
    await expectLikeRebuild();
    expect(await indexedFiles('gone')).toEqual([first]);
    expect(await inputTokens('gone')).toBe(100);

    writeCopy(SECOND, 'gone', { turns: 1, at: T0 });
    await reindex();
    expect(await indexedFiles('gone')).toEqual([first]);
    rmSync(join(FIRST, M1), { recursive: true });
    await expectLikeRebuild();
    expect(await indexedFiles('gone')).toEqual([second]);
    expect(await inputTokens('gone')).toBe(100);
  });

  it('is told apart from the same path of another machine and from this machine itself', async () => {
    writeMirrorMachine(SECOND, M2);
    writeMirrorMachine(SECOND, localMachine().id);
    writeCopy(FIRST, 'm1-only', { turns: 1, at: T0 });
    const other = writeCopy(SECOND, 'm1-only', { turns: 2, at: T0 + 60, machine: M2 });
    writeCopy(SECOND, 'own', { turns: 1, at: T0, machine: localMachine().id });
    await reindex();
    // One id on two machines is one session in the lists, but both files stay in the index.
    expect(await rows(`SELECT machine_id FROM files WHERE path = '${other}'`)).toEqual([{ machine_id: M2 }]);
    expect(await rows('SELECT count(*) AS n FROM files')).toEqual([{ n: 2 }]);
    expect(await rows(`SELECT id FROM sessions WHERE id = 'own'`)).toEqual([]);
    await expectLikeRebuild();
  });

  it('gives a whole session when a stopped upload left its files in different storages', async () => {
    const codex = mirrorRoot(FIRST, M1, 'codex');
    const { parent, child } = writeCodexSubagentPair(codex, { parentId: 'split-parent', childId: 'split-child' });
    await reindex();
    const whole = await rows('SELECT * EXCLUDE (size_bytes) FROM sessions ORDER BY id');
    const count = await rows('SELECT count(*) AS n FROM events');
    copyToSecond();
    rmSync(parent);
    rmSync(join(SECOND, child.slice(FIRST.length)));
    await expectLikeRebuild();
    expect(await rows('SELECT * EXCLUDE (size_bytes) FROM sessions ORDER BY id')).toEqual(whole);
    expect(await rows('SELECT count(*) AS n FROM events')).toEqual(count);
  });
});

describe('a mirror that cannot be read', () => {
  const places = [
    ['the mirror of the default storage', () => FIRST, 'first'],
    ['the mirror of another storage', () => SECOND, 'second'],
    ['the directory of all other mirrors', () => MIRRORS, 'second'],
    ['the machine in the default storage', () => join(FIRST, M1), 'first'],
    ['the machine in another storage', () => join(SECOND, M1), 'second'],
  ] as const;

  it.skipIf(!canLock).each(places)('keeps its sessions and still counts a session once: %s', async (_, dir, which) => {
    const [mine, other] = which === 'first' ? [FIRST, SECOND] : [SECOND, FIRST];
    const only = writeCopy(mine, 'only-here', { turns: 1, at: T0 });
    const newer = writeCopy(mine, 'newer-here', { turns: 2, at: T0 + 60 });
    writeCopy(other, 'newer-here', { turns: 1, at: T0 });
    const beside = writeCopy(other, 'beside', { turns: 1, at: T0 });
    await reindex();
    const before = await dump();
    const unlock = lock(dir());

    await reindex();
    expect(await dump()).toEqual(before);

    // Changes in the mirror that can be read still arrive.
    rmSync(beside);
    const added = writeCopy(other, 'added', { turns: 1, at: T0 });
    const replaced = writeCopy(other, 'newer-here', { turns: 3, at: T0 + 120 });
    await reindex();
    expect(await indexedFiles('only-here')).toEqual([only]);
    expect(await indexedFiles('beside')).toEqual([]);
    expect(await indexedFiles('added')).toEqual([added]);
    expect(await indexedFiles('newer-here')).toEqual([replaced]);
    expect(await inputTokens('newer-here')).toBe(300);

    // The copy that lost its place cannot come back unread, and the session is not counted twice then.
    unlock();
    rmSync(replaced);
    await expectLikeRebuild();
    expect(await indexedFiles('newer-here')).toEqual([newer]);
    expect(await inputTokens('newer-here')).toBe(200);
  });

  it('keeps the sessions of a machine whose machine.json is torn in one mirror, and follows the other', async () => {
    const only = writeCopy(SECOND, 'torn-only', { turns: 1, at: T0 });
    writeCopy(FIRST, 'torn-both', { turns: 1, at: T0 });
    const newer = writeCopy(SECOND, 'torn-both', { turns: 2, at: T0 + 60 });
    const gone = writeCopy(FIRST, 'torn-gone', { turns: 1, at: T0 });
    await reindex();
    writeFileSync(join(SECOND, M1, 'machine.json'), '{"id":');
    rmSync(gone);
    await reindex();
    expect(await indexedFiles('torn-only')).toEqual([only]);
    expect(await indexedFiles('torn-both')).toEqual([newer]);
    expect(await indexedFiles('torn-gone')).toEqual([]);
    writeMirrorMachine(SECOND, M1);
    await expectLikeRebuild();
    expect(await indexedFiles('torn-both')).toEqual([newer]);
  });

  it('keeps the sessions of one agent when its files in one mirror cannot be listed', async () => {
    const only = writeCopy(SECOND, 'listed-only', { turns: 1, at: T0 });
    const both = writeCopy(SECOND, 'listed-both', { turns: 2, at: T0 + 60 });
    writeCopy(FIRST, 'listed-both', { turns: 1, at: T0 });
    const gone = writeCopy(FIRST, 'listed-gone', { turns: 1, at: T0 });
    await reindex();
    rmSync(gone);
    await withThrowingDiscover('claude-code', (p) => p.startsWith(SECOND), async () => {
      await reindex();
      expect(await indexedFiles('listed-only')).toEqual([only]);
      expect(await indexedFiles('listed-both')).toEqual([both]);
      expect(await indexedFiles('listed-gone')).toEqual([]);
    });
    await expectLikeRebuild();
  });

  it('that is gone for good takes its sessions with it, and leaves what the other one has', async () => {
    writeCopy(SECOND, 'dropped', { turns: 1, at: T0 });
    writeCopy(SECOND, 'in-both', { turns: 2, at: T0 + 60 });
    const first = writeCopy(FIRST, 'in-both', { turns: 1, at: T0 });
    await reindex();
    rmSync(SECOND, { recursive: true });
    await expectLikeRebuild();
    expect(await indexedFiles('dropped')).toEqual([]);
    expect(await indexedFiles('in-both')).toEqual([first]);
    expect(existsSync(first) && statSync(first).mtimeMs).toBe(T0 * 1000);
    expect(await rows(`SELECT id FROM machines WHERE id = '${M1}'`)).toEqual([{ id: M1 }]);
  });

  it('is not made up from a directory that is no storage', async () => {
    const stray = join(MIRRORS, 'not-a-storage');
    mkdirSync(stray, { recursive: true });
    writeMirrorMachine(stray, M1);
    writeCopy(stray, 'stray', { turns: 1, at: T0 });
    await reindex();
    expect(await rows(`SELECT id FROM sessions WHERE id = 'stray'`)).toEqual([]);
  });
});
