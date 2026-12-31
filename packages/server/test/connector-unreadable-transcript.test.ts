import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AGENT_FIXTURES, sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { readTable, type Row } from './golden.js';
import { jsonl } from './helpers.js';

sandboxUser();
const { connectors } = await import('../src/connectors/registry.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const prepared = connectors.filter((c) => c.prepare !== undefined);
const ids = prepared.map((c) => c.id);

/** Runs `check` while the file at `path` is replaced by what `put` leaves there. */
async function replaced(path: string, put: () => void, check: () => Promise<void>): Promise<void> {
  const aside = `${path}.aside`;
  renameSync(path, aside);
  try {
    put();
    await check();
  } finally {
    rmSync(path, { recursive: true, force: true });
    renameSync(aside, path);
  }
}

interface Source {
  /** A read of the transcript fails. A directory fails to read for root too, unlike a file without permissions. */
  unreadable(path: string, check: () => Promise<void>): Promise<void>;
  /** The transcript can be read, but it has no usable records. */
  unusable: Record<string, (path: string, check: () => Promise<void>) => Promise<void>>;
}

const files: Source = {
  unreadable: (path, check) => replaced(path, () => mkdirSync(path), check),
  unusable: {
    'an empty file': (path, check) => replaced(path, () => writeFileSync(path, ''), check),
    'only malformed lines': (path, check) => replaced(path, () => writeFileSync(path, '{"type":\nnot json\n\n'), check),
  },
};

const opencodeDb = (): string => join(envDir('OPENCODE_DATA_DIR'), 'opencode.db');
async function withoutRows(sql: string, path: string, check: () => Promise<void>): Promise<void> {
  const content = readFileSync(opencodeDb());
  const db = new DatabaseSync(opencodeDb());
  db.prepare(sql).run(path.slice(path.indexOf('#') + 1));
  db.close();
  try {
    await check();
  } finally {
    writeFileSync(opencodeDb(), content);
  }
}

// The connectors whose transcripts are no files of their own.
const OTHER_SOURCES: Record<string, Source> = {
  opencode: {
    unreadable: (path, check) => withoutRows('DELETE FROM session WHERE id = ?', path, check),
    unusable: {
      'a session without messages': (path, check) => withoutRows('DELETE FROM message WHERE session_id = ?', path, check),
    },
  },
};

const connectorOf = (id: string) => connectors.find((c) => c.id === id)!;
const sourceOf = (id: string): Source => OTHER_SOURCES[id] ?? files;
const transcriptsOf = (id: string): string[] => {
  const connector = connectorOf(id);
  return connector.roots().flatMap((root) => connector.discover(root).map((f) => f.path)).sort();
};
const prepare = async (id: string, path: string): Promise<string> =>
  connectorOf(id).prepare!(path).then(() => 'resolved', () => 'rejected');
const preparedRows = (id: string, path: string): Promise<Row[]> =>
  readTable(`SELECT session_id, uuid FROM (${connectorOf(id).eventsProjectionSql(path)})`, 'uuid');

beforeAll(() => {
  writeAgents();
  // Junie's index names one of its two fixture sessions, and discovery goes by the index.
  appendFileSync(join(envDir('JUNIE_SESSIONS_DIR'), 'index.jsonl'), jsonl([{ sessionId: 'session-260709-unlisted' }]));
});
afterAll(() => closeConnection());

describe('the transcripts of every connector that prepares them', () => {
  it.each(ids)('have a fixture, and a way to make them unreadable (%s)', (id) => {
    expect(Object.keys(AGENT_FIXTURES)).toContain(id);
    const paths = transcriptsOf(id);
    expect(paths.length).toBeGreaterThan(0);
    if (id in OTHER_SOURCES) return;
    for (const path of paths) expect([path, statSync(path, { throwIfNoEntry: false })?.isFile()]).toEqual([path, true]);
  });

  it('include a Codex guardian rollout, which has a parser of its own', async () => {
    const uuids: unknown[] = [];
    for (const path of transcriptsOf('codex')) {
      await connectorOf('codex').prepare!(path);
      uuids.push(...(await preparedRows('codex', path)).map((r) => r.uuid));
    }
    expect(uuids).toContainEqual(expect.stringContaining('-guardian-'));
  });
});

describe('a transcript that cannot be read', () => {
  it.each(ids)('fails prepare, which works again once it is readable (%s)', async (id) => {
    for (const path of transcriptsOf(id)) {
      expect([path, await prepare(id, path)]).toEqual([path, 'resolved']);
      const before = await preparedRows(id, path);
      expect([path, before.length > 0]).toEqual([path, true]);
      await sourceOf(id).unreadable(path, async () => {
        expect([path, await prepare(id, path)]).toEqual([path, 'rejected']);
      });
      expect([path, await prepare(id, path)]).toEqual([path, 'resolved']);
      expect(await preparedRows(id, path)).toEqual(before);
    }
  });

  it.each(ids)('does not fail loadSession, which returns nothing of it (%s)', async (id) => {
    for (const path of transcriptsOf(id)) {
      await connectorOf(id).prepare!(path);
      const sessionId = String((await preparedRows(id, path))[0]!.session_id);
      await sourceOf(id).unreadable(path, async () => {
        const { mainEvents } = await connectorOf(id).loadSession(sessionId, [path]);
        expect([path, mainEvents]).toEqual([path, []]);
      });
    }
  });

  it('fails prepare when the whole opencode database is gone or is no database', async () => {
    const [path] = transcriptsOf('opencode');
    await replaced(opencodeDb(), () => {}, async () => expect(await prepare('opencode', path!)).toBe('rejected'));
    await replaced(opencodeDb(), () => mkdirSync(opencodeDb()), async () => expect(await prepare('opencode', path!)).toBe('rejected'));
  });
});

describe('a transcript that can be read but has no usable records', () => {
  const cases = ids.flatMap((id) => Object.keys(sourceOf(id).unusable).map((name) => [name, id] as const));

  it.each(cases)('gives an empty result for %s (%s)', async (name, id) => {
    for (const path of transcriptsOf(id)) {
      await connectorOf(id).prepare!(path);
      await sourceOf(id).unusable[name]!(path, async () => {
        expect([path, await prepare(id, path)]).toEqual([path, 'resolved']);
        expect([path, await preparedRows(id, path)]).toEqual([path, []]);
      });
    }
  });
});
