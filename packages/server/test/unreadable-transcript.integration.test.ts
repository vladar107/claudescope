import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, chmodSync, rmSync, statSync, truncateSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { codexId } from './golden-fixtures/codex.js';
import { AGENT_FIXTURES, sandboxUser } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { rows, writeAgentSession } from './mirror-fixture.js';

sandboxUser();
const { connectors } = await import('../src/connectors/registry.js');
const { reindex, expireFailedLoadBackoffForTests } = await import('../src/data/indexing/index.js');
const { loadSessionData } = await import('../src/data/sessions/loader.js');
const { closeConnection } = await import('../src/db/duckdb.js');

// Neither Windows nor root lets chmod stop a read.
const chmodStopsReads = process.platform !== 'win32' && process.getuid?.() !== 0;
const locked: string[] = [];
const lock = (path: string): void => {
  locked.push(path);
  chmodSync(path, 0o000);
};
const unlock = (): void => {
  for (const path of locked.splice(0)) chmodSync(path, 0o644);
};

const codexSessions: string[] = [];
const writeCodexSession = (sessionId: string): string => {
  const path = writeAgentSession('codex', envDir('CODEX_SESSIONS_DIR'), { sessionId, prompt: 'first question' });
  codexSessions.push(path);
  return path;
};
const addQuestion = (path: string, text: string): void => {
  appendFileSync(
    path,
    jsonl([{ type: 'response_item', timestamp: '2026-06-01T10:01:00.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }]),
  );
  bumpMtime(path);
};
const textsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT text_content FROM events WHERE file_path = '${path}' AND text_content <> '' ORDER BY ts, uuid`)).map((r) => r.text_content);
const sessionRow = (id: string): Promise<unknown[]> =>
  rows(`SELECT id, connector_id, message_count, input_tokens, output_tokens FROM sessions WHERE id = '${id}'`);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => closeConnection());

describe.skipIf(!chmodStopsReads)('a Codex rollout that cannot be read', () => {
  it('keeps its session and is read again once it is readable, although it did not change since', async () => {
    const path = writeCodexSession('codex-locked');
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    const session = await sessionRow('codex-locked');
    expect(session).toHaveLength(1);
    expect(await textsOf(path)).toEqual(['first question', 'done']);

    addQuestion(path, 'later question');
    lock(path);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
    expect(await textsOf(path)).toEqual(['first question', 'done']);
    expect(await sessionRow('codex-locked')).toEqual(session);
    expect((await loadSessionData('codex-locked')).mainEvents).toEqual([]);

    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
    expect(await textsOf(path)).toEqual(['first question', 'done']);
    expect(await sessionRow('codex-locked')).toEqual(session);

    const { mtimeMs, size } = statSync(path);
    unlock();
    expect(statSync(path)).toMatchObject({ mtimeMs, size });
    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await textsOf(path)).toEqual(['first question', 'done', 'later question']);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 0 });
  });

  it('is indexed once it is readable when it never was before', async () => {
    const path = writeCodexSession('codex-born-locked');
    lock(path);
    expect(await reindex()).toMatchObject({ reindexed: 0, failed: 1 });
    expect(await sessionRow('codex-born-locked')).toEqual([]);
    unlock();
    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await sessionRow('codex-born-locked')).toHaveLength(1);
  });

  it('is compared with its session in the failing pass and the next one, then ever less often', async () => {
    const path = writeCodexSession('codex-checked');
    await reindex();
    addQuestion(path, 'later question');
    lock(path);
    const check = vi.spyOn(connectors.find((c) => c.id === 'codex')!, 'loadSession');
    const pass = async (): Promise<number> => {
      check.mockClear();
      await reindex();
      return check.mock.calls.filter(([, paths]) => paths.includes(path)).length;
    };
    let now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      // Every failed retry waits longer for the next one, so that at last only the checks are left for half an hour.
      for (let i = 0; i < 8; i++) {
        expect(await reindex()).toMatchObject({ failed: 1 });
        vi.setSystemTime((now += 3_600_000));
      }
      const checkedAt: number[] = [];
      for (let sec = 0; sec <= 1800; sec += 30) {
        vi.setSystemTime(now + sec * 1000);
        const checks = await pass();
        expect([sec, checks <= 1]).toEqual([sec, true]);
        if (checks === 1) checkedAt.push(sec);
      }
      expect(checkedAt.slice(0, 2)).toEqual([0, 30]);
      const waits = checkedAt.slice(2).map((sec, i) => sec - checkedAt[i + 1]!);
      expect(waits.length).toBeGreaterThan(2);
      expect(waits[0]).toBeGreaterThan(30);
      for (const [i, wait] of waits.slice(1).entries()) expect(wait).toBeGreaterThan(waits[i]!);

      expect(await pass()).toBe(0);
      expireFailedLoadBackoffForTests();
      expect(await pass()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('counts a Codex rollout that was emptied as read, not as failed', async () => {
  const path = writeCodexSession('codex-emptied');
  await reindex();
  expect(await sessionRow('codex-emptied')).toHaveLength(1);
  truncateSync(path);
  bumpMtime(path);
  expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
  expect(await textsOf(path)).toEqual([]);
  expect(await sessionRow('codex-emptied')).toEqual([]);
});

describe.skipIf(!chmodStopsReads)('the sessions of a connector whose transcripts changed but cannot be read', () => {
  // The transcripts of opencode are rows of one database: when that cannot be read, discovery fails before a load.
  const ids = connectors.filter((c) => c.prepare && c.id !== 'opencode').map((c) => c.id);
  const transcriptsOf = (id: string): string[] => {
    const connector = connectors.find((c) => c.id === id)!;
    return connector.roots().flatMap((root) => connector.discover(root).map((f) => f.path)).sort();
  };
  const indexed = async (id: string) => ({
    events: await rows(`SELECT e.session_id, e.uuid, e.text_content, e.output_tokens FROM events e
                        JOIN files f ON f.path = e.file_path WHERE f.connector_id = '${id}' ORDER BY ALL`),
    sessions: await rows(`SELECT id, message_count, output_tokens FROM sessions WHERE connector_id = '${id}' ORDER BY id`),
  });

  const right = new Map<string, Awaited<ReturnType<typeof indexed>>>();
  /** A test starts from a right index whatever the one before it left. */
  async function ensureRight(id: string, paths: string[]): Promise<Awaited<ReturnType<typeof indexed>>> {
    if (!isDeepStrictEqual(await indexed(id), right.get(id))) {
      paths.forEach(bumpMtime);
      expect(await reindex()).toMatchObject({ failed: 0 });
      expect(await indexed(id)).toEqual(right.get(id));
    }
    return right.get(id)!;
  }
  async function changeAndLock(paths: string[], unreadable: string[], failed = unreadable.length): Promise<void> {
    paths.forEach(bumpMtime);
    unreadable.forEach(lock);
    expect([unreadable, await reindex()]).toMatchObject([unreadable, { reindexed: paths.length - failed, failed }]);
  }
  async function unlockAndRetry(failed: number): Promise<void> {
    unlock();
    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ reindexed: failed, failed: 0 });
  }

  beforeAll(async () => {
    for (const path of codexSessions) rmSync(path);
    for (const id of ids) AGENT_FIXTURES[id]!();
    expect(await reindex()).toMatchObject({ failed: 0 });
    for (const id of ids) right.set(id, await indexed(id));
  });

  // A subagent's transcript finds its session through the one of its parent.
  const filesOfRuns = async (id: string): Promise<string[]> =>
    (
      await rows(`SELECT path FROM files WHERE connector_id = '${id}' AND session_id IS NOT NULL
                  QUALIFY count(*) OVER (PARTITION BY session_id) > 1 ORDER BY path`)
    ).map((r) => String(r.path));
  const isPiRoot = (path: string): boolean => path.endsWith('_pi-main.jsonl');
  const isParentOfGuardian = (path: string): boolean => path.endsWith(`${codexId(100)}.jsonl`);
  const withRunFiles = ['codex', 'pi', 'antigravity', 'grok'];

  it('include sessions of several transcripts where the agent writes one for each subagent', async () => {
    for (const id of ids) expect([id, (await filesOfRuns(id)).length > 1]).toEqual([id, withRunFiles.includes(id)]);
  });

  it.each(withRunFiles)('stay as they were when one transcript of several cannot be read, and after the retry (%s)', async (id) => {
    const paths = await filesOfRuns(id);
    const before = await ensureRight(id, paths);
    if (id === 'pi') expect(paths.filter(isPiRoot)).toHaveLength(1);
    if (id === 'codex') expect(paths.filter(isParentOfGuardian)).toHaveLength(1);
    for (const path of paths) {
      // Only the root file of a pi session records its id, so without it no run can be assigned to a session.
      // The cost of a Codex guardian review depends on its parent, so without that it is not read either.
      const failed = id === 'pi' && isPiRoot(path) ? paths.length : id === 'codex' && isParentOfGuardian(path) ? 2 : 1;
      await changeAndLock(paths, [path], failed);
      expect([path, await indexed(id)]).toEqual([path, before]);
      await unlockAndRetry(failed);
      expect([path, await indexed(id)]).toEqual([path, before]);
    }
  });

  it.each(ids)('stay as they were when no transcript can be read, and after the retry (%s)', async (id) => {
    const paths = transcriptsOf(id);
    const before = await ensureRight(id, paths);
    expect([before.events.length > 0, before.sessions.length > 0]).toEqual([true, true]);
    await changeAndLock(paths, paths);
    expect(await indexed(id)).toEqual(before);
    for (const session of before.sessions) await loadSessionData(String(session.id));
    await unlockAndRetry(paths.length);
    expect(await indexed(id)).toEqual(before);
  });

  // Unlike the runs of the fixtures, this one does not name its parent.
  it('keep an Antigravity run that only the spawn result of its unreadable parent links to them', async () => {
    const [parentId, runId] = ['44444444-0000-4000-8000-000000000000', '55555555-0000-4000-8000-000000000000'];
    const root = envDir('ANTIGRAVITY_CLI_DIR');
    const parent = writeAgentSession('antigravity', root, { sessionId: parentId });
    const run = writeAgentSession('antigravity', root, { sessionId: runId, prompt: 'Map the caves.' });
    const step = { source: 'MODEL', status: 'DONE', created_at: '2026-06-01T10:00:05.000Z' };
    appendFileSync(
      parent,
      jsonl([
        { ...step, step_index: 2, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'Map the caves.', TypeName: 'scout' } }] },
        { ...step, step_index: 3, type: 'GENERIC', content: `Created the following subagent\n${JSON.stringify({ conversationId: runId })}` },
      ]),
    );
    await reindex();
    const sessionsOf = (path: string): Promise<unknown[]> => rows(`SELECT session_id, count(*)::INT AS n FROM events WHERE file_path = '${path}' GROUP BY ALL`);
    const before = [await sessionsOf(parent), await sessionsOf(run)];
    expect(before).toEqual([[{ session_id: parentId, n: expect.any(Number) }], [{ session_id: parentId, n: 2 }]]);

    await changeAndLock([parent, run], [parent]);
    expect([await sessionsOf(parent), await sessionsOf(run)]).toEqual(before);
    // The run goes on while its parent stays unreadable.
    bumpMtime(run);
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await sessionsOf(run)).toEqual(before[1]);

    unlock();
    expireFailedLoadBackoffForTests();
    expect(await reindex()).toMatchObject({ failed: 0 });
    expect([await sessionsOf(parent), await sessionsOf(run)]).toEqual(before);
    bumpMtime(run);
    await reindex();
    expect(await sessionsOf(run)).toEqual(before[1]);
  });
});
