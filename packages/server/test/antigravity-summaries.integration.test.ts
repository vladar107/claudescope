import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  filesIn, folderUri, localPath, startWriter, summariesDb, summarySql, writeSummaries, type SummaryRow, type Writer,
} from './antigravity-summaries-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, BETA, clock, envDir, putLines, sandboxHome } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, lock, passOf, startServer, unlock, type Server } from './unreadable-fixture.js';

sandboxUser();
const app = envDir('ANTIGRAVITY_DIR');
const cli = envDir('ANTIGRAVITY_CLI_DIR');
const UNKNOWN = '(unknown — Antigravity)';
const NO_PROJECT = '(no project)';

let server: Server = await startServer();
let writer: Writer | undefined;

const conv = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const transcriptOf = (root: string, id: string): string => join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

function converse(root: string, id: string, prompt: string, spawns?: string): string {
  const at = clock('2026-07-20T09:00:00.000Z');
  const step = (i: number, source: string, type: string, extra: object) => ({ step_index: i, source, type, status: 'DONE', created_at: at(i), ...extra });
  return putLines(transcriptOf(root, id), [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Done.' }),
    ...(spawns
      ? [
          step(2, 'MODEL', 'PLANNER_RESPONSE', { content: '', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'Map the caves.', Role: 'Explorer', TypeName: 'scout' } }] }),
          step(3, 'MODEL', 'GENERIC', { content: `Created the following subagent\n${JSON.stringify({ conversationId: spawns })}` }),
        ]
      : []),
  ]);
}

const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(server);
const loads = async (reindexed: number): Promise<void> => {
  expect(await pass()).toEqual({ reindexed, failed: 0 });
  expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
};
const restart = async (): Promise<void> => {
  server = await startServer(server);
};

/** The project and the title of each session, by id. */
async function shown(): Promise<Record<string, [project: unknown, title: unknown]>> {
  const sessions = await rows('SELECT id, project_cwd, title FROM sessions ORDER BY id');
  return Object.fromEntries(sessions.map((s) => [s.id, [s.project_cwd, s.title]]));
}

beforeEach(async () => {
  for (const dir of [app, cli]) rmSync(dir, { recursive: true, force: true });
  await pass();
  expect(await shown()).toEqual({});
});
afterEach(async () => {
  unlock();
  await writer?.close();
  writer = undefined;
});
afterAll(() => server.closeConnection());

describe('the project and the title of a session', () => {
  const remote = 'vscode-remote://ssh-remote%2Bbox/srv/app';
  const cases: [string, Omit<SummaryRow, 'id' | 'title'>, string][] = [
    ['one folder', { workspace: [ACME] }, localPath(ACME)],
    ['a percent-encoded folder', { workspace: ['/golden/café #1 %20'] }, localPath('/golden/café #1 %20')],
    ['several folders', { workspace: [BETA, ACME] }, localPath(BETA)],
    ['a local folder after a remote one', { workspace: JSON.stringify([remote, folderUri(ACME)]) }, localPath(ACME)],
    ['a folder although it is outside of a project', { workspace: [ACME], project: 'outside-of-project' }, localPath(ACME)],
    ['no folder, outside of a project', { workspace: '', project: 'outside-of-project' }, NO_PROJECT],
    ['an empty list, outside of a project', { workspace: '[]', project: 'outside-of-project' }, NO_PROJECT],
    ['no folder in a project', { workspace: '' }, UNKNOWN],
    ['no folder in the default project of the CLI', { workspace: '', project: 'default-cli-project' }, UNKNOWN],
    ['only a remote folder', { workspace: JSON.stringify([remote]) }, UNKNOWN],
    ['a broken list', { workspace: '["file:///gold' }, UNKNOWN],
    ['a list of other things', { workspace: '[null, 7, {"uri": "x"}, ""]' }, UNKNOWN],
  ];

  it('come from the database, whatever it says of the folder', async () => {
    writeSummaries(app, cases.map(([name, row], i) => ({ id: conv(i), title: `About ${name}`, ...row })));
    cases.forEach((_, i) => converse(app, conv(i), 'the first message'));

    await loads(cases.length);

    expect(await shown()).toEqual(Object.fromEntries(cases.map(([name, , project], i) => [conv(i), [project, `About ${name}`]])));
  });

  it('are unknown and the first message when the database does not have them', async () => {
    for (const n of [1, 2, 3]) converse(app, conv(n), `first message ${n}`);
    writeSummaries(app, [{ id: conv(1), title: '', workspace: [ACME] }, { id: conv(2), title: 'Named', workspace: [BETA] }]);

    await loads(3);

    expect(await shown()).toEqual({
      [conv(1)]: [localPath(ACME), 'first message 1'],
      [conv(2)]: [localPath(BETA), 'Named'],
      [conv(3)]: [UNKNOWN, 'first message 3'],
    });
  });

  it('of the CLI come from its history and from the database of its own root', async () => {
    for (const n of [1, 2]) converse(cli, conv(n), `first message ${n}`);
    converse(app, conv(3), 'first message 3');
    putLines(join(cli, 'history.jsonl'), [{ display: 'x', timestamp: 1, workspace: ACME, conversationId: conv(1) }]);
    writeSummaries(cli, [
      { id: conv(1), title: 'In the history', workspace: [BETA] },
      { id: conv(2), title: 'Not in the history', workspace: [BETA] },
      { id: conv(3), title: 'Of the other root', workspace: [BETA] },
    ]);
    writeSummaries(app, [{ id: conv(1), title: 'Of the other root', workspace: [BETA] }]);

    await loads(3);

    expect(await shown()).toEqual({
      [conv(1)]: [ACME, 'In the history'],
      [conv(2)]: [localPath(BETA), 'Not in the history'],
      [conv(3)]: [UNKNOWN, 'first message 3'],
    });
  });
});

describe('a subagent', () => {
  const [PARENT, CHILD] = [conv(1), conv(2)];
  const childRows = (): Promise<Record<string, unknown>[]> =>
    rows(`SELECT DISTINCT session_id, cwd FROM events WHERE file_path = '${transcriptOf(app, CHILD)}'`);

  beforeEach(() => {
    converse(app, PARENT, 'the first message', CHILD);
    converse(app, CHILD, 'Map the caves.');
  });

  it('is in the folder and the session of its root conversation, and never names it', async () => {
    writeSummaries(app, [{ id: PARENT, title: 'The root', workspace: [ACME] }, { id: CHILD, title: 'The run', workspace: [BETA] }]);
    await loads(2);
    expect(await shown()).toEqual({ [PARENT]: [localPath(ACME), 'The root'] });
    expect(await childRows()).toEqual([{ session_id: PARENT, cwd: localPath(ACME) }]);

    bumpMtime(transcriptOf(app, CHILD));
    await loads(1);
    expect(await shown()).toEqual({ [PARENT]: [localPath(ACME), 'The root'] });
  });

  it('does not name a root conversation without a title', async () => {
    writeSummaries(app, [{ id: PARENT, title: '', workspace: [ACME] }, { id: CHILD, title: 'The run' }]);
    await loads(2);
    expect(await shown()).toEqual({ [PARENT]: [localPath(ACME), 'the first message'] });
  });

  it('moves with its root conversation', async () => {
    writeSummaries(app, [{ id: PARENT, title: 'The root', workspace: [ACME] }]);
    await loads(2);
    writeSummaries(app, [{ id: PARENT, title: 'The root', workspace: [BETA] }]);
    await loads(2);
    expect(await shown()).toEqual({ [PARENT]: [localPath(BETA), 'The root'] });
    expect(await childRows()).toEqual([{ session_id: PARENT, cwd: localPath(BETA) }]);
  });
});

describe.each([false, true])('an indexed session, without a change of its transcript (restarts: %s)', (restarts) => {
  const next = async (reindexed: number): Promise<void> => {
    if (restarts) await restart();
    await loads(reindexed);
  };

  it('gets a folder and a title that are new, changed or gone', async () => {
    converse(app, conv(1), 'the first message');
    converse(app, conv(2), 'another session');
    await next(2);
    const other = { [conv(2)]: [UNKNOWN, 'another session'] };
    expect(await shown()).toEqual({ [conv(1)]: [UNKNOWN, 'the first message'], ...other });

    const states: [SummaryRow, [string, string]][] = [
      [{ id: conv(1), workspace: [ACME] }, [localPath(ACME), 'the first message']],
      [{ id: conv(1), workspace: [ACME], title: 'Early name' }, [localPath(ACME), 'Early name']],
      [{ id: conv(1), workspace: [ACME], title: 'Later name' }, [localPath(ACME), 'Later name']],
      [{ id: conv(1), workspace: [BETA], title: 'Later name' }, [localPath(BETA), 'Later name']],
      [{ id: conv(1), project: 'outside-of-project', title: 'Later name' }, [NO_PROJECT, 'Later name']],
      [{ id: conv(1), project: 'outside-of-project' }, [NO_PROJECT, 'the first message']],
      [{ id: conv(1) }, [UNKNOWN, 'the first message']],
    ];
    for (const [row, expected] of states) {
      writeSummaries(app, [row]);
      await next(1);
      expect(await shown()).toEqual({ [conv(1)]: expected, ...other });
    }
    await next(0);
  });

  it('gets what the running app has only in the log, and its folder is left as it was', async () => {
    converse(app, conv(1), 'the first message');
    writeSummaries(app, [{ id: conv(1), title: 'Early name', workspace: [ACME] }]);
    await next(1);
    writer = await startWriter(summariesDb(app));
    for (const title of ['Later name', 'Newest name']) {
      await writer.exec(summarySql({ id: conv(1), title, workspace: [BETA] }));
      const before = filesIn(app);
      expect(Object.keys(before)).toContain(`${summariesDb(app)}-wal`);
      await next(1);
      expect(await shown()).toEqual({ [conv(1)]: [localPath(BETA), title] });
      expect(filesIn(app)).toEqual(before);
    }

    await writer.close();
    writer = undefined;
    const before = filesIn(app);
    expect(Object.keys(before)).not.toContain(`${summariesDb(app)}-wal`);
    await next(0);
    expect(await shown()).toEqual({ [conv(1)]: [localPath(BETA), 'Newest name'] });
    expect(filesIn(app)).toEqual(before);
  });
});

it('a renamed session shows its new title also when both titles make its file look the same to the indexer', async () => {
  converse(app, conv(1), 'the first message');
  const rename = (title: string): string => writeSummaries(app, [{ id: conv(1), title, workspace: [ACME] }]);
  const connector = server.connectors.find((c) => c.id === 'antigravity')!;
  const look = (): string => {
    const { size, mtimeMs } = connector.discover(connector.roots().find((r) => r.path === app)!)[0]!;
    return `${size}:${mtimeMs}`;
  };
  const seen = new Map<string, string>();
  for (let i = 0; i < 200; i++) {
    const title = `Fix the lamp ${i}`;
    rename(title);
    const twin = seen.get(look());
    seen.set(look(), title);
    if (twin === undefined) continue;
    rename(twin);
    await pass();
    rename(title);
    await pass();
    expect(await shown()).toEqual({ [conv(1)]: [localPath(ACME), title] });
    return;
  }
});

describe('while the database cannot be read', () => {
  const db = summariesDb(app);
  const [PARENT, CHILD, LATER] = [conv(1), conv(2), conv(3)];
  const alter = (sql: string): void => {
    const d = new DatabaseSync(db);
    d.exec(sql);
    d.close();
  };
  const breaks: [string, boolean, () => () => void][] = [
    ['access is denied', chmodStopsReads, () => {
      lock(db);
      return unlock;
    }],
    ['it holds something else', true, () => {
      const original = readFileSync(db);
      writeFileSync(db, 'not a database '.repeat(500));
      return () => writeFileSync(db, original);
    }],
    ['it has no such column', true, () => {
      alter('ALTER TABLE conversation_summaries RENAME COLUMN workspace_uris TO folders');
      return () => alter('ALTER TABLE conversation_summaries RENAME COLUMN folders TO workspace_uris');
    }],
    ['it has no such table', true, () => {
      alter('ALTER TABLE conversation_summaries RENAME TO conversations');
      return () => alter('ALTER TABLE conversations RENAME TO conversation_summaries');
    }],
  ];
  const cases = breaks.flatMap(([name, can, damage]) => [false, true].map((restarts) => ({ name, can, damage, restarts })));

  describe.each(cases)('because $name (restarts meanwhile: $restarts)', ({ can, damage, restarts }) => {
    it.skipIf(!can)('sessions keep their folder and title, and get the new ones once it can be read', async () => {
      converse(app, PARENT, 'the first message', CHILD);
      converse(app, CHILD, 'Map the caves.');
      writeSummaries(app, [
        { id: PARENT, title: 'The root', workspace: [ACME] },
        { id: LATER, title: 'A later one', workspace: [BETA] },
      ]);
      await loads(2);
      const kept = { [PARENT]: [localPath(ACME), 'The root'] };
      expect(await shown()).toEqual(kept);

      const repair = damage();
      if (restarts) await restart();
      await loads(0);
      expect(await shown()).toEqual(kept);

      for (const id of [PARENT, CHILD]) bumpMtime(transcriptOf(app, id));
      converse(app, LATER, 'the first message of a later one');
      await loads(3);
      expect(await shown()).toMatchObject(kept);
      if (restarts) await restart();
      await loads(0);
      expect(await shown()).toMatchObject(kept);

      repair();
      await pass();
      await loads(0);
      expect(await shown()).toEqual({ ...kept, [LATER]: [localPath(BETA), 'A later one'] });

      writeSummaries(app, [{ id: PARENT, title: 'Renamed', workspace: [BETA] }]);
      await loads(2);
      expect((await shown())[PARENT]).toEqual([localPath(BETA), 'Renamed']);
    });
  });
});

describe('how often the database is read', () => {
  const MB = 1 << 20;
  const START = Date.parse('2026-07-21T09:00:00.000Z');
  const ID = conv(1);
  let n = 0;
  let root: string;
  let read: () => { title: string | undefined; read: boolean };

  /** Zeros behind the pages and a log of zeros mean nothing to SQLite, and take no time to write. */
  const write = (title: string, dbBytes = 0, logBytes = 0): void => {
    const db = writeSummaries(root, [{ id: ID, title, workspace: [ACME] }]);
    if (dbBytes) truncateSync(db, dbBytes);
    if (logBytes) {
      writeFileSync(`${db}-wal`, '');
      truncateSync(`${db}-wal`, logBytes);
    }
  };
  const at = (ms: number): void => void vi.setSystemTime(START + ms);

  beforeEach(async () => {
    root = join(sandboxHome(), `summaries-${++n}`);
    const { readSummaries } = await import('../src/connectors/antigravity/summaries.js');
    read = () => {
      const summaries = readSummaries(root);
      return { title: summaries.byConv.get(ID)?.title, read: summaries.read };
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the database', 17 * MB, 0],
    ['the database with its log', 9 * MB, 8 * MB],
  ])('a change is seen only 30 seconds after the last read when %s is over 16 MB', (_, dbBytes, logBytes) => {
    write('First', dbBytes, logBytes);
    expect(read()).toEqual({ title: 'First', read: true });
    for (const [from, old, next] of [[0, 'First', 'Second'], [30_000, 'Second', 'Third']] as const) {
      write(next, dbBytes, logBytes);
      for (const ms of [0, 15_000, 29_999]) {
        at(from + ms);
        expect(read(), `after ${from + ms} ms`).toEqual({ title: old, read: true });
      }
      at(from + 30_000);
      expect(read()).toEqual({ title: next, read: true });
    }
  });

  it('a change is seen at once when the database and its log are smaller', () => {
    for (const title of ['First', 'Second', 'Third']) {
      write(title, 9 * MB, 6 * MB);
      expect(read()).toEqual({ title, read: true });
    }
  });

  it('a read that failed is repeated at once when the file changes', () => {
    write('First');
    expect(read()).toEqual({ title: 'First', read: true });
    writeFileSync(summariesDb(root), 'not a database '.repeat(500));
    expect(read()).toEqual({ title: 'First', read: false });
    rmSync(summariesDb(root));
    write('Second');
    expect(read()).toEqual({ title: 'Second', read: true });
  });

  it.skipIf(!chmodStopsReads)('a read that failed is repeated at once when access comes back', () => {
    write('First');
    lock(summariesDb(root));
    expect(read()).toEqual({ title: undefined, read: false });
    unlock();
    expect(read()).toEqual({ title: 'First', read: true });
  });

  it('a read that failed for another reason is repeated after 30 seconds', () => {
    write('First');
    const cacheDir = join(envDir('CLAUDESCOPE_HOME'), 'cache');
    mkdirSync(cacheDir, { recursive: true });
    // A file in its place leaves no room for the copy.
    renameSync(cacheDir, `${cacheDir}.aside`);
    writeFileSync(cacheDir, '');
    try {
      expect(read()).toEqual({ title: undefined, read: false });
    } finally {
      rmSync(cacheDir);
      renameSync(`${cacheDir}.aside`, cacheDir);
    }
    for (const ms of [0, 15_000, 29_999]) {
      at(ms);
      expect(read(), `after ${ms} ms`).toEqual({ title: undefined, read: false });
    }
    at(30_000);
    expect(read()).toEqual({ title: 'First', read: true });
  });
});
