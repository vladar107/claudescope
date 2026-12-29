import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import { jsonl, ts } from './helpers.js';
import { mirrorRoot, rows, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-failed-load-');
const { reindex, expireFailedLoadBackoffForTests } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { loadSessionData } = await import('../src/data/sessions/loader.js');
const { localMachine } = await import('../src/machine.js');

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

async function failedLoadOf(path: string): Promise<void> {
  const run = DuckDBConnection.prototype.run;
  let failures = 0;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
    if (failures === 0 && /^\s*INSERT INTO events\b/.test(sql)) {
      failures += 1;
      return Promise.reject(new Error('injected write failure'));
    }
    return run.call(this, sql, ...rest);
  });
  try {
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
  } finally {
    spy.mockRestore();
  }
  expect(failures).toBe(1);
  expect(await rows(`SELECT uuid FROM events WHERE file_path = '${path}'`)).toEqual([]);
}

const editsOf = async (id: string): Promise<unknown[]> =>
  (await rows(`SELECT file_path FROM file_edits WHERE session_id = '${id}' ORDER BY file_path`)).map((r) => r.file_path);
const edited = (...names: string[]): string[] => names.map((n) => `/tmp/proj/${n}.ts`);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

describe('a file of a session is rewritten to another session and its load fails halfway', () => {
  async function rewrittenAndFailed(s: string, x: string): Promise<{ kept: string; failed: string }> {
    const kept = transcript(localRoot, `${s}-kept`);
    const failed = transcript(localRoot, `${s}-failed`);
    put(kept, s, 'kept');
    put(failed, s, 'old');
    await reindex();
    expect(await editsOf(s)).toEqual(edited('kept', 'old'));
    put(failed, x, 'new');
    await failedLoadOf(failed);
    return { kept, failed };
  }

  it('drops the edits it had at once', async () => {
    await rewrittenAndFailed('once', 'once-x');
    expect(await editsOf('once')).toEqual(edited('kept'));
  });

  it('gives the session none of its new edits while it waits for the retry', async () => {
    const { kept } = await rewrittenAndFailed('waits', 'waits-x');
    put(kept, 'waits', 'kept', 'later');
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await editsOf('waits')).toEqual(edited('kept', 'later'));
    expect((await loadSessionData('waits')).mainEvents).toHaveLength(3);
    expect((await loadSessionData('waits', undefined, { indexed: true })).mainEvents).toHaveLength(2);

    expireFailedLoadBackoffForTests();
    await reindex();
    expect(await editsOf('waits')).toEqual(edited('kept', 'later'));
    expect(await editsOf('waits-x')).toEqual(edited('new'));
  });

  it('takes its edits along when it is deleted before the retry', async () => {
    const { failed } = await rewrittenAndFailed('deleted', 'deleted-x');
    rmSync(failed);
    await reindex();
    expect(await editsOf('deleted')).toEqual(edited('kept'));
    expect(await editsOf('deleted-x')).toEqual([]);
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
    rmSync(local);
    await reindex();
    await reindex();
    expect(await machineOf()).toEqual([{ machine_id: MIRROR }]);
    expect(await editsOf('copied')).toEqual(edited('mirror', 'shared'));
    expect(await editsOf('copied-x')).toEqual([]);
  });
});
