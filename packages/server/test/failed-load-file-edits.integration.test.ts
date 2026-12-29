import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import Fastify from 'fastify';
import type { SessionDetailResponse } from '@claudescope/shared';
import { jsonl, ts } from './helpers.js';
import { mirrorRoot, rows, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-failed-load-');
const { reindex, expireFailedLoadBackoffForTests } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { loadSessionData } = await import('../src/data/sessions/loader.js');
const { localMachine } = await import('../src/machine.js');
const { registerRoutes } = await import('../src/routes/index.js');
const app = Fastify();
await registerRoutes(app);

const MIRROR = randomUUID();
const localRoot = box.localRoots['claude-code'];

let clock = 0;
const transcript = (root: string, name: string): string => join(root, 'enc-proj', `${name}.jsonl`);

function put(path: string, sessionId: string, ...edited: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    jsonl(
      edited.map((name, i) => ({
        type: 'assistant', sessionId, cwd: '/tmp/proj', isSidechain: false, uuid: `${sessionId}-${name}`, parentUuid: null, timestamp: ts(i),
        message: {
          id: `msg-${sessionId}-${name}`, role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'tool_use', id: `call-${sessionId}-${name}`, name: 'Edit', input: { file_path: `/tmp/proj/${name}.ts`, old_string: 'one', new_string: 'two' } }],
        },
      })),
    ),
  );
  clock += 1;
  utimesSync(path, 1000 + clock, 1000 + clock);
}

const WRITE_OF = {
  'before its old events are deleted': /^\s*CREATE OR REPLACE TABLE stage\.events\b/,
  halfway: /^\s*INSERT INTO events\b/,
};
type When = keyof typeof WRITE_OF;
const WHENS = Object.keys(WRITE_OF) as When[];

const uuidsIn = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT uuid FROM events WHERE file_path = '${path}' ORDER BY uuid`)).map((r) => r.uuid);

/** Runs one pass in which the first write that matches fails. */
async function passWithFailedWrite(write: RegExp, pass: () => Promise<void>): Promise<void> {
  const run = DuckDBConnection.prototype.run;
  let failures = 0;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
    if (failures === 0 && write.test(sql)) {
      failures += 1;
      return Promise.reject(new Error('injected write failure'));
    }
    return run.call(this, sql, ...rest);
  });
  try {
    await pass();
  } finally {
    spy.mockRestore();
  }
  expect(failures).toBe(1);
}

async function failedLoadOf(path: string, when: When = 'halfway'): Promise<void> {
  await passWithFailedWrite(WRITE_OF[when], async () => {
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
  });
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(path), expect.any(Error));
}

const editsOf = async (id: string): Promise<unknown[]> =>
  (await rows(`SELECT file_path FROM file_edits WHERE session_id = '${id}' ORDER BY file_path`)).map((r) => r.file_path);
/** The messages on the page of a session, which has to be the same with and without the threads of its runs. */
async function shownOf(id: string): Promise<string[]> {
  const [plain, summary] = await Promise.all(
    ['', '?subagents=summary'].map(async (query) => {
      const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}${query}` });
      expect([query, res.statusCode]).toEqual([query, 200]);
      const { thread, subagents } = res.json<SessionDetailResponse>();
      expect(subagents).toEqual([]);
      return thread.map((item) => item.uuid).sort();
    }),
  );
  expect(summary).toEqual(plain);
  return plain!;
}
const messages = (id: string, ...names: string[]): string[] => names.map((n) => `${id}-${n}`);
const edited = (...names: string[]): string[] => names.map((n) => `/tmp/proj/${n}.ts`);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app.close();
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

async function rewrittenAndFailed(s: string, x: string, when: When = 'halfway'): Promise<{ kept: string; failed: string; old: { mtime: Date; size: number } }> {
  const kept = transcript(localRoot, `${s}-kept`);
  const failed = transcript(localRoot, `${s}-failed`);
  put(kept, s, 'kept');
  put(failed, s, 'old');
  await reindex();
  expect(await editsOf(s)).toEqual(edited('kept', 'old'));
  const old = statSync(failed);
  put(failed, x, 'new');
  await failedLoadOf(failed, when);
  expect(await uuidsIn(failed)).toEqual(when === 'halfway' ? [] : messages(s, 'old'));
  return { kept, failed, old };
}

describe('a file of a session is rewritten to another session and its load fails halfway', () => {
  it('drops the edits it had at once', async () => {
    await rewrittenAndFailed('once', 'once-x');
    expect(await editsOf('once')).toEqual(edited('kept'));
  });

  it('takes its edits along when it is deleted before the retry', async () => {
    const { failed } = await rewrittenAndFailed('deleted', 'deleted-x');
    rmSync(failed);
    await reindex();
    expect(await editsOf('deleted')).toEqual(edited('kept'));
    expect(await editsOf('deleted-x')).toEqual([]);
  });
});

describe('a file is rewritten but still holds its session, and its load fails halfway', () => {
  it('loads the old version again when it comes back with its old time and size', async () => {
    const [kept, path] = [transcript(localRoot, 'restored-kept'), transcript(localRoot, 'restored')];
    const sizeOf = async (): Promise<unknown> => (await rows(`SELECT size_bytes FROM sessions WHERE id = 'restored'`))[0]?.size_bytes;
    put(kept, 'restored', 'kept');
    put(path, 'restored', 'old', 'older');
    await reindex();
    const old = { content: readFileSync(path), time: statSync(path).mtime };
    put(path, 'restored', 'new');
    await failedLoadOf(path);
    expect(await uuidsIn(path)).toEqual([]);
    expect(await sizeOf()).toBe(statSync(kept).size);

    writeFileSync(path, old.content);
    utimesSync(path, old.time, old.time);
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await uuidsIn(path)).toEqual(messages('restored', 'old', 'older'));
    expect(await editsOf('restored')).toEqual(edited('kept', 'old', 'older'));
    expect(await shownOf('restored')).toEqual(messages('restored', 'kept', 'old', 'older'));
    expect(await sizeOf()).toBe(statSync(kept).size + old.content.length);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 0 });
  });
});

describe('a file is deleted and its removal from the index fails halfway', () => {
  it('loads the file again when it comes back with its old time and size', async () => {
    const path = transcript(localRoot, 'removed');
    put(path, 'removed', 'old', 'older');
    await reindex();
    const old = { content: readFileSync(path), time: statSync(path).mtime };
    rmSync(path);
    await passWithFailedWrite(/^\s*DELETE FROM compactions\b/, () => expect(reindex()).rejects.toThrow('injected write failure'));
    expect(await uuidsIn(path)).toEqual([]);

    writeFileSync(path, old.content);
    utimesSync(path, old.time, old.time);
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await uuidsIn(path)).toEqual(messages('removed', 'old', 'older'));
    expect(await editsOf('removed')).toEqual(edited('old', 'older'));
    expect(await shownOf('removed')).toEqual(messages('removed', 'old', 'older'));
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 0 });
  });
});

describe.each(WHENS)('a load fails %s', (when) => {
  const id = (name: string): string => `${name}-${WHENS.indexOf(when)}`;

  it('shows and counts nothing of another session that the file holds now, until the retry', async () => {
    const [s, x] = [id('waits'), id('waits-x')];
    const { kept } = await rewrittenAndFailed(s, x, when);
    expect(await shownOf(s)).toEqual(messages(s, 'kept'));

    put(kept, s, 'kept', 'later');
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await editsOf(s)).toEqual(expect.arrayContaining(edited('kept', 'later')));
    expect(await editsOf(s)).not.toContain(edited('new')[0]);
    expect(await shownOf(s)).toEqual(messages(s, 'kept', 'later'));
    expect((await loadSessionData(s)).mainEvents).toHaveLength(2);

    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ failed: 0 });
    expect(await editsOf(s)).toEqual(edited('kept', 'later'));
    expect(await shownOf(s)).toEqual(messages(s, 'kept', 'later'));
    expect(await editsOf(x)).toEqual(edited('new'));
    expect(await shownOf(x)).toEqual(messages(x, 'new'));
  });

  it('loads the old version of the file again when it comes back with its old time and size', async () => {
    const [s, x] = [id('back'), id('back-x')];
    const { failed, old } = await rewrittenAndFailed(s, x, when);
    put(failed, s, 'old');
    utimesSync(failed, old.mtime, old.mtime);
    expect(statSync(failed).size).toBe(old.size);

    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await editsOf(s)).toEqual(edited('kept', 'old'));
    expect(await shownOf(s)).toEqual(messages(s, 'kept', 'old'));
  });

  it('still shows a file that holds the session, with its new lines', async () => {
    const s = id('grows');
    const path = transcript(localRoot, s);
    put(path, s, 'old');
    await reindex();
    put(path, s, 'old', 'later');
    await failedLoadOf(path, when);
    expect(await shownOf(s)).toEqual(messages(s, 'later', 'old'));
  });
});

it('keeps the connector of a session whose only file was rewritten, while its old events are indexed', async () => {
  const path = transcript(localRoot, 'only');
  const connectorOf = (): Promise<unknown[]> => rows(`SELECT connector_id FROM sessions WHERE id = 'only'`);
  put(path, 'only', 'old');
  await reindex();
  put(path, 'only-x', 'new');
  await failedLoadOf(path, 'before its old events are deleted');
  expect(await uuidsIn(path)).toEqual(messages('only', 'old'));
  expect(await connectorOf()).toEqual([{ connector_id: 'claude-code' }]);
  expect(await shownOf('only')).toEqual([]);
});

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file that cannot be read when its load fails', () => {
  async function unreadableDuringLoad(path: string): Promise<void> {
    chmodSync(path, 0o000);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
    chmodSync(path, 0o644);
  }

  it('stays with its session, which shows it once it is readable', async () => {
    const path = transcript(localRoot, 'locked');
    put(path, 'locked', 'old');
    await reindex();
    put(path, 'locked', 'old', 'later');
    await unreadableDuringLoad(path);
    expect(await shownOf('locked')).toEqual(messages('locked', 'later', 'old'));
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(await shownOf('locked')).toEqual(messages('locked', 'later', 'old'));
  });

  it('gives its session no edits of another session that it turns out to hold', async () => {
    const [kept, path] = [transcript(localRoot, 'hidden-kept'), transcript(localRoot, 'hidden')];
    put(kept, 'hidden', 'kept');
    put(path, 'hidden', 'old');
    await reindex();
    put(path, 'hidden-x', 'new');
    await unreadableDuringLoad(path);
    put(kept, 'hidden', 'kept', 'later');
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await editsOf('hidden')).not.toContain(edited('new')[0]);
  });

  it('leaves the page of its session in the next pass, also when that has no file to load', async () => {
    const [kept, path] = [transcript(localRoot, 'idle-kept'), transcript(localRoot, 'idle')];
    put(kept, 'idle', 'kept');
    put(path, 'idle', 'old');
    await reindex();
    put(path, 'idle-x', 'new');
    await unreadableDuringLoad(path);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(await shownOf('idle')).toEqual(messages('idle', 'kept'));

    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ failed: 0 });
    expect(await shownOf('idle')).toEqual(messages('idle', 'kept'));
    expect(await editsOf('idle')).toEqual(edited('kept'));
    expect(await shownOf('idle-x')).toEqual(messages('idle-x', 'new'));
    expect(await editsOf('idle-x')).toEqual(edited('new'));
  });
});

describe('a local copy that shadows a mirror copy is rewritten and its load fails halfway', () => {
  it('gives the session back to the mirror copy, with its edits only, once the local file is deleted', async () => {
    writeMirrorMachine(box.mirrorDir, MIRROR);
    const local = transcript(localRoot, 'copied');
    const mirror = transcript(mirrorRoot(box.mirrorDir, MIRROR, 'claude-code'), 'copied');
    const machineOf = (): Promise<unknown[]> => rows(`SELECT machine_id FROM sessions WHERE id = 'copied'`);
    put(local, 'copied', 'shared', 'local');
    put(mirror, 'copied', 'shared', 'mirror');
    await reindex();
    expect(await machineOf()).toEqual([{ machine_id: localMachine().id }]);
    expect(await editsOf('copied')).toEqual(edited('local', 'shared'));

    put(local, 'copied-x', 'new');
    await failedLoadOf(local);
    expect(await uuidsIn(local)).toEqual([]);
    rmSync(local);
    await reindex();
    await reindex();
    expect(await machineOf()).toEqual([{ machine_id: MIRROR }]);
    expect(await editsOf('copied')).toEqual(edited('mirror', 'shared'));
    expect(await editsOf('copied-x')).toEqual([]);
  });
});
