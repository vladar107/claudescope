import { beforeAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SessionData } from '../src/data/sessions/loader.js';
import { AGENT_FIXTURES, sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { jsonl } from './helpers.js';

const disk = vi.hoisted(() => ({
  reads: [] as string[],
  onRead: undefined as (() => void) | undefined,
  note(path: unknown): void {
    disk.reads.push(String(path));
    disk.onRead?.();
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const noted = <F extends (...args: never[]) => unknown>(read: F, path?: string): F =>
    ((...args: Parameters<F>) => {
      disk.note(path ?? args[0]);
      return read(...args);
    }) as F;
  // Node opens the file of an aborted stream and closes it unread, so the reads count here.
  const createReadStream = ((path: string, options: object) =>
    fs.createReadStream(path, { ...options, fs: { ...fs, read: noted((...args: Parameters<typeof fs.read>) => fs.read(...args), path) } })) as typeof fs.createReadStream;
  return { ...fs, readFileSync: noted(fs.readFileSync), openSync: noted(fs.openSync), createReadStream };
});

vi.mock('node:sqlite', async (importOriginal) => {
  const sqlite = await importOriginal<typeof import('node:sqlite')>();
  class DatabaseSync extends sqlite.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
      disk.note(args[0]);
      super(...args);
    }
    // A database can stay open from one load to the next, so each query counts too.
    override prepare(...args: Parameters<InstanceType<typeof sqlite.DatabaseSync>['prepare']>) {
      disk.note(args[0]);
      return super.prepare(...args);
    }
  }
  return { ...sqlite, DatabaseSync };
});

sandboxUser();
const { connectors } = await import('../src/connectors/registry.js');

const ids = connectors.map((c) => c.id);

// Every transcript of the agent in one load, so that also a format with one file per session reads several.
async function transcriptsOf(id: string) {
  const connector = connectors.find((c) => c.id === id)!;
  const paths = connector.roots().flatMap((root) => connector.discover(root).map((f) => f.path)).sort();
  const load = (signal?: AbortSignal): Promise<SessionData> => connector.loadSession('any', paths, signal ? { signal } : undefined);
  return { connector, paths, load };
}

const rejectionOf = (load: Promise<unknown>): Promise<unknown> => load.then(() => 'resolved', (err: unknown) => err);

beforeAll(() => {
  writeAgents();
  // Junie's index names one of its two fixture sessions, and discovery goes by the index.
  appendFileSync(join(envDir('JUNIE_SESSIONS_DIR'), 'index.jsonl'), jsonl([{ sessionId: 'session-260709-unlisted' }]));
});

describe('loadSession with an abort signal', () => {
  it('has several transcripts of every registered connector', async () => {
    expect(Object.keys(AGENT_FIXTURES).sort()).toEqual([...ids].sort());
    for (const id of ids) expect([id, (await transcriptsOf(id)).paths.length > 1]).toEqual([id, true]);
  });

  it.each(ids)('gives the same session when the signal never aborts (%s)', async (id) => {
    const { load } = await transcriptsOf(id);
    const plain = await load();
    expect([...plain.mainEvents, ...plain.subagents.flatMap((s) => s.events)]).not.toEqual([]);
    expect(await load(new AbortController().signal)).toEqual(plain);
  });

  it.each(ids)('rejects and reads nothing when it is aborted already (%s)', async (id) => {
    const { load } = await transcriptsOf(id);
    disk.reads = [];
    expect(await rejectionOf(load(AbortSignal.abort()))).toBeInstanceOf(Error);
    expect(disk.reads).toEqual([]);
  });

  it.each(ids)('rejects and reads no other file when it is aborted during the first one (%s)', async (id) => {
    const { load } = await transcriptsOf(id);
    const stop = new AbortController();
    const after: string[] = [];
    let scheduled = false;
    disk.onRead = () => {
      if (stop.signal.aborted) after.push(disk.reads.at(-1)!);
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => stop.abort());
    };
    try {
      expect(await rejectionOf(load(stop.signal))).toBeInstanceOf(Error);
    } finally {
      disk.onRead = undefined;
    }
    expect([scheduled, after]).toEqual([true, []]);
  });

  it.each(ids)('rejects an aborted load of transcripts that are gone from disk (%s)', async (id) => {
    const { connector, paths } = await transcriptsOf(id);
    const gone = paths.map((p) => join(dirname(p), 'gone', basename(p)));
    expect(await rejectionOf(connector.loadSession('any', gone, { signal: AbortSignal.abort() }))).toBeInstanceOf(Error);
  });
});
