import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FREEHAND_T0, modelCall, writeFreehandSession } from './freehand-fixture.js';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { ACME, BETA, clock, envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { rows, writeAgentSession } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, settle, startServer, unlock, type Server } from './unreadable-fixture.js';

sandboxUser();
let server: Server = await startServer();

const at = clock('2026-07-23T10:00:00.000Z');
const grokDir = join(envDir('GROK_SESSIONS_DIR'), encodeURIComponent(ACME), 'grok-main');
const freehandDir = join(envDir('FREEHAND_SESSIONS_DIR'), '20260722-100000-main01');
const headlessDir = join(envDir('FREEHAND_SESSIONS_DIR'), 'freehand-headless');
const copilotDir = join(envDir('COPILOT_SESSIONS_DIR'), 'copilot-crash');
const grokLine = { type: 'assistant', content: 'One more thing.', model_id: 'grok-4.5' };

interface SideFile {
  agent: 'grok' | 'freehand' | 'copilot';
  session: string;
  transcript: string;
  side: string;
  line: Record<string, unknown>;
}
const sideFiles: [string, SideFile][] = [
  ['Grok updates.jsonl', { agent: 'grok', session: 'grok-main', transcript: join(grokDir, 'chat_history.jsonl'), side: join(grokDir, 'updates.jsonl'), line: grokLine }],
  ['Grok summary.json', { agent: 'grok', session: 'grok-main', transcript: join(grokDir, 'chat_history.jsonl'), side: join(grokDir, 'summary.json'), line: grokLine }],
  ['FreeHand session.json', {
    agent: 'freehand', session: '20260722-100000-main01', transcript: join(freehandDir, 'log', 'journal.jsonl'), side: join(freehandDir, 'session.json'),
    line: { ts: Date.parse(at(0)) / 1000, turn: 4, kind: 'assistant', text: 'One more thing.' },
  }],
  // The journal of a headless session does not hold its prompt.
  ['FreeHand task.md', {
    agent: 'freehand', session: 'freehand-headless', transcript: join(headlessDir, 'log', 'journal.jsonl'), side: join(headlessDir, 'task.md'),
    line: { ts: Date.parse(at(0)) / 1000, turn: 4, kind: 'assistant', text: 'One more thing.' },
  }],
  // The session was cut off, so only this file names its project.
  ['Copilot workspace.yaml', {
    agent: 'copilot', session: 'copilot-crash', transcript: join(copilotDir, 'events.jsonl'), side: join(copilotDir, 'workspace.yaml'),
    line: { type: 'assistant.message', data: { messageId: 'x9', model: 'gpt-5-mini', content: 'One more thing.' }, id: 'x9', timestamp: at(0) },
  }],
];

// Windows gives a folder the size 0, and a read of 0 bytes does not fail.
const folderStopsReads = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'folder-read-'));
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    const { size } = fstatSync(fd);
    readSync(fd, Buffer.alloc(size), 0, size, 0);
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true });
  }
})();

const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(server);
const projectOf = async (session: string): Promise<unknown> =>
  (await rows(`SELECT project_cwd FROM sessions WHERE id = '${session}'`))[0]?.project_cwd;
const textsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT text_content FROM events WHERE file_path = '${path}' AND text_content <> ''`)).map((r) => r.text_content);

beforeAll(async () => {
  writeAgents();
  writeFreehandSession(envDir('FREEHAND_SESSIONS_DIR'), 'freehand-headless', [
    modelCall(1, 1),
    { ts: FREEHAND_T0 + 2, turn: 1, kind: 'assistant', text: 'Charted.' },
  ], { info: { cwd: ACME, project: ACME }, task: 'chart the trench' });
  await pass();
  expect(await textsOf(join(headlessDir, 'log', 'journal.jsonl'))).toContain('chart the trench');
});
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

describe.each(sideFiles)('%s', (_, { agent, session, transcript, side, line }) => {
  let original: Buffer;
  beforeAll(() => {
    original = readFileSync(transcript);
  });
  // Reads the transcript again, so that a test starts from a right index whatever the one before it left.
  beforeEach(async () => {
    writeFileSync(transcript, original);
    bumpMtime(transcript);
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
  });

  it.skipIf(!chmodStopsReads)('fails the load of a changed session while it cannot be read, and keeps its rows', async () => {
    const before = await indexedOf(agent);
    expect(await projectOf(session)).toEqual(agent === 'copilot' ? BETA : ACME);
    lock(side);
    // Unchanged, the session is not read at all.
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    bumpMtime(transcript);
    for (let i = 0; i < 2; i++) {
      expect(await pass()).toEqual({ reindexed: 0, failed: 1 });
      expect(await indexedOf(agent)).toEqual(before);
    }
    const { mainEvents } = await server.loadSessionData(session);
    expect(mainEvents.length).toBeGreaterThan(0);

    unlock();
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await indexedOf(agent)).toEqual(before);
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  });

  it.skipIf(!chmodStopsReads)('lets what was added meanwhile be indexed once it is readable, also after a restart', async () => {
    const before = await indexedOf(agent);
    lock(side);
    appendFileSync(transcript, jsonl([line]));
    bumpMtime(transcript);
    server = await startServer(server);
    expect(await pass()).toEqual({ reindexed: 0, failed: 1 });
    expect(await indexedOf(agent)).toEqual(before);
    unlock();
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await textsOf(transcript)).toContain('One more thing.');

    writeFileSync(transcript, original);
    bumpMtime(transcript);
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await indexedOf(agent)).toEqual(before);
  });

  it('may be missing', async () => {
    const before = await indexedOf(agent);
    renameSync(side, `${side}.aside`);
    try {
      bumpMtime(transcript);
      expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
      expect((await textsOf(transcript)).length).toBeGreaterThan(0);
    } finally {
      renameSync(`${side}.aside`, side);
    }
    bumpMtime(transcript);
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await indexedOf(agent)).toEqual(before);
  });
});

describe.skipIf(!chmodStopsReads)('Antigravity history.jsonl that cannot be read', () => {
  const cli = envDir('ANTIGRAVITY_CLI_DIR');
  const conv = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  const transcriptOf = (id: string): string => join(cli, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

  it.each([false, true])('leaves a changed conversation and its run in their project (after a restart: %s)', async (restart) => {
    const before = await indexedOf('antigravity');
    expect(await projectOf(conv(1))).toBe(ACME);
    lock(join(cli, 'history.jsonl'));
    if (restart) server = await startServer(server);
    for (let i = 0; i < 2; i++) {
      for (const n of [1, 2]) bumpMtime(transcriptOf(conv(n)));
      expect(await pass()).toEqual({ reindexed: 2, failed: 0 });
      expect(await indexedOf('antigravity')).toEqual(before);
    }
    unlock();
    for (const n of [1, 2]) bumpMtime(transcriptOf(conv(n)));
    expect(await pass()).toEqual({ reindexed: 2, failed: 0 });
    expect(await indexedOf('antigravity')).toEqual(before);
  });

  it.each([false, true])('gives a new conversation its project once it can be read, without a change of its own (after a restart: %s)', async (restart) => {
    const before = await indexedOf('antigravity');
    const id = conv(restart ? 8 : 7);
    const history = readFileSync(join(cli, 'history.jsonl'));
    // Agents can still add to it.
    lock(join(cli, 'history.jsonl'), 0o200);
    writeAgentSession('antigravity', cli, { sessionId: id, cwd: BETA });
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await rows(`SELECT id FROM sessions WHERE id = '${id}'`)).toEqual([{ id }]);
    expect(await projectOf(id)).not.toBe(BETA);
    for (let i = 0; i < 2; i++) expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    if (restart) {
      server = await startServer(server);
      for (let i = 0; i < 2; i++) expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    }
    unlock();
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await projectOf(id)).toBe(BETA);
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });

    rmSync(transcriptOf(id));
    writeFileSync(join(cli, 'history.jsonl'), history);
    expect(await pass()).toMatchObject({ failed: 0 });
    expect(await indexedOf('antigravity')).toEqual(before);
  });
});

describe('FreeHand tool output that cannot be read', () => {
  const journal = join(freehandDir, 'log', 'journal.jsonl');
  const outputs = join(freehandDir, 'log', 'outputs');
  const failedOutput = join(outputs, 't2.txt');
  const complete = ['sh: poetry: command not found\n[exit 127, 0.5s]'];
  const statusOnly = ['[exit 127, 0.5s]'];
  const errorsOf = async (): Promise<unknown[]> =>
    (await rows(`SELECT tool_error_text FROM events WHERE file_path = '${journal}' AND tool_error_text IS NOT NULL`)).map((r) => r.tool_error_text);
  /** Unlike `pass`, it leaves the delay of a retry as it is. */
  const nextPass = async (): Promise<{ reindexed: number; failed: number }> => {
    const { reindexed, failed } = await server.reindex();
    return { reindexed, failed };
  };
  const expectIdle = async (): Promise<void> => {
    for (let i = 0; i < 2; i++) expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  };

  let original: Buffer;
  let before: Awaited<ReturnType<typeof indexedOf>>;
  beforeAll(() => {
    original = readFileSync(journal);
  });
  beforeEach(async () => {
    writeFileSync(journal, original);
    bumpMtime(journal);
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOf()).toEqual(complete);
    before = await indexedOf('freehand');
  });

  const parts = [['file', failedOutput], ['folder', outputs]] as const;
  const restarts = ['no restart', 'a restart before it is readable', 'a restart after it is readable'] as const;
  const cases = parts.flatMap(([part, path]) => restarts.map((restart) => ({ part, path, restart })));

  it.skipIf(!chmodStopsReads).each(cases)('is in the index once it can be read, without a change of the journal ($part, $restart)', async ({ path, restart }) => {
    lock(path);
    bumpMtime(journal);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOf()).toEqual(statusOnly);
    await expectIdle();
    if (restart === 'a restart before it is readable') {
      server = await startServer(server);
      await settle(server);
      expect(server.hasOutdatedFiles()).toBe(false);
      expect(await errorsOf()).toEqual(statusOnly);
      await expectIdle();
    }

    unlock();
    if (restart === 'a restart after it is readable') {
      server = await startServer(server);
      await settle(server);
    } else {
      expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    }
    expect(await errorsOf()).toEqual(complete);
    expect(await indexedOf('freehand')).toEqual(before);
    await expectIdle();
  });

  it.skipIf(!chmodStopsReads)('does not hold back a journal that changes meanwhile', async () => {
    lock(failedOutput);
    bumpMtime(journal);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    appendFileSync(journal, jsonl([{ ts: Date.parse(at(0)) / 1000, turn: 4, kind: 'assistant', text: 'One more thing.' }]));
    bumpMtime(journal);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await textsOf(journal)).toContain('One more thing.');
    expect(await errorsOf()).toEqual(statusOnly);
    await expectIdle();

    unlock();
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOf()).toEqual(complete);
    expect(await textsOf(journal)).toContain('One more thing.');
  });

  it.skipIf(!chmodStopsReads)('is in the index although another output still cannot be read', async () => {
    const mode = statSync(failedOutput).mode & 0o777;
    lock(join(outputs, 't1.txt'));
    lock(failedOutput);
    bumpMtime(journal);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    chmodSync(failedOutput, mode);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOf()).toEqual(complete);
    await expectIdle();
  });

  it('may be missing', async () => {
    const { atime, mtime } = statSync(outputs);
    renameSync(failedOutput, `${failedOutput}.aside`);
    try {
      bumpMtime(journal);
      expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
      expect(await errorsOf()).toEqual(statusOnly);
      await expectIdle();
      server = await startServer(server);
      await expectIdle();
    } finally {
      renameSync(`${failedOutput}.aside`, failedOutput);
      utimesSync(outputs, atime, mtime);
    }
  });

  describe.skipIf(!folderStopsReads)('although access is granted', () => {
    /** A folder in its place: it can be opened, but a read of it fails. The folder around it looks unchanged. */
    async function whileReadFails(run: (repair: () => void) => Promise<void>): Promise<void> {
      const { atime, mtime } = statSync(outputs);
      let broken = true;
      const repair = (): void => {
        if (!broken) return;
        broken = false;
        rmSync(failedOutput, { recursive: true });
        renameSync(`${failedOutput}.aside`, failedOutput);
        utimesSync(outputs, atime, mtime);
      };
      renameSync(failedOutput, `${failedOutput}.aside`);
      mkdirSync(failedOutput);
      utimesSync(outputs, atime, mtime);
      try {
        await run(repair);
      } finally {
        repair();
      }
    }

    it('is tried again after a delay, not in every pass', async () => {
      await whileReadFails(async (repair) => {
        bumpMtime(journal);
        expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
        expect(await errorsOf()).toEqual(statusOnly);
        for (let i = 0; i < 2; i++) expect(await nextPass()).toEqual({ reindexed: 0, failed: 0 });
        expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
        expect(await nextPass()).toEqual({ reindexed: 0, failed: 0 });
        repair();
        expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
        expect(await errorsOf()).toEqual(complete);
        expect(await indexedOf('freehand')).toEqual(before);
        await expectIdle();
      });
    });

    it.skipIf(!chmodStopsReads)('is tried again after a delay while access to another output is denied', async () => {
      lock(join(outputs, 't1.txt'));
      await whileReadFails(async (repair) => {
        bumpMtime(journal);
        expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
        expect(await errorsOf()).toEqual(statusOnly);
        repair();
        expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
        expect(await errorsOf()).toEqual(complete);
      });
    });
  });
});
