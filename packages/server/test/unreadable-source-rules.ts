import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { envDir, REMOTE_MACHINE, sandboxHome } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import { mirrorRoot, writeAgentSession, type SyncedAgent } from './mirror-fixture.js';
import { chmodStopsReads, indexedOfEach, lock, passOf, startServer, unlock, type Indexed } from './unreadable-fixture.js';

// Each test reads the transcripts of every agent several times.
vi.setConfig({ testTimeout: 120_000 });

sandboxUser();
export const world = { server: await startServer() };
export const ids = world.server.connectors.map((c) => c.id);
export const syncedIds = world.server.connectors.filter((c) => c.sync).map((c) => c.id);

// The one file that names the sessions of the agent, relative to its first root.
const INDEX_FILES: Record<string, string> = { junie: 'index.jsonl', opencode: '' };
// The transcripts of opencode are rows of its database.
export const fileOf = (path: string): string => path.replace(/#.*$/, '');
export const isFile = (path: string): boolean => fileOf(path) === path;

export const mirrorDir = join(envDir('CLAUDESCOPE_HOME'), 'mirror');
export const machineDir = join(mirrorDir, REMOTE_MACHINE);
export type Place = 'on this machine' | 'in a mirror';

const connectorOf = (id: string) => world.server.connectors.find((c) => c.id === id)!;
export const rootsOf = (id: string, place: Place) =>
  connectorOf(id).roots().map((r) => (place === 'on this machine' ? r : { ...r, path: mirrorRoot(mirrorDir, REMOTE_MACHINE, id as SyncedAgent, r.name) }));
/** The transcripts that can be found now. */
export const transcriptsOf = (id: string, place: Place): string[] => {
  try {
    return rootsOf(id, place).flatMap((root) => connectorOf(id).discover(root).map((f) => f.path)).sort();
  } catch {
    return [];
  }
};

/** For each root, the folders from the one of its deepest transcript up to the one that holds the root. */
const foldersOf = (id: string, place: Place): string[][] =>
  rootsOf(id, place).map((root) => {
    const found = connectorOf(id).discover(root).map((f) => fileOf(f.path));
    const deepest = found.sort((a, b) => b.split(sep).length - a.split(sep).length || (a < b ? -1 : 1))[0]!;
    const folders = [dirname(deepest)];
    while (folders.at(-1) !== dirname(root.path)) folders.push(dirname(folders.at(-1)!));
    return folders;
  });
// The deepest transcripts are the ones of nested subagents.
const LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
/** Picks one of `foldersOf`. Below its root, a mirror is read by the same code as the sources of this machine. */
const LOCKED: Record<Place, [string, (folders: string[]) => string | undefined][]> = {
  'on this machine': LEVELS.map((level) => [`the folder ${level} levels above a transcript`, (folders) => folders[level]]),
  'in a mirror': [['the root', (folders) => folders.at(-2)], ['the folder of the root', (folders) => folders.at(-1)]],
};

export const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(world.server);

/** What has to stay while a source cannot be read. Of a file that can be read, only its session is compared. */
function keptOf({ files, events, sessions, titles, compactions, cache }: Indexed, id: string, isKept: (path: string) => boolean): unknown {
  const kept = files.filter((f) => isKept(String(f.path)));
  const keptSessions = new Set(kept.map((f) => f.session_id));
  return {
    files,
    ids: sessions.map((s) => s.id),
    sessions: sessions.filter((s) => keptSessions.has(s.id)),
    titles: titles.filter((t) => keptSessions.has(t.session_id)),
    events: events.filter((e) => isKept(String(e.file_path))),
    compactions: compactions.filter((c) => isKept(String(c.file_path))),
    cache: kept.map((f) => cache[basename(world.server.ndjsonCache(id).path(String(f.path)))]),
  };
}
const withoutEdits = ({ edits: _, ...rest }: Indexed): Omit<Indexed, 'edits'> => rest;

export function rules(place: Place, agents: string[]): void {
  const right = new Map<string, Indexed>();
  const each = <T>(of: (id: string) => T): Record<string, T> => Object.fromEntries(agents.map((id) => [id, of(id)]));
  const eachIndexed = async <T>(of: (indexed: Indexed, id: string) => T): Promise<Record<string, T>> => {
    const all = await indexedOfEach(agents);
    return each((id) => of(all[id]!, id));
  };
  const eachRight = <T>(of: (indexed: Indexed, id: string) => T): Record<string, T> => each((id) => of(right.get(id)!, id));
  const change = (id: string): void => transcriptsOf(id, place).filter(isFile).forEach(bumpMtime);

  beforeAll(async () => {
    for (const [id, indexed] of Object.entries(await indexedOfEach(agents))) right.set(id, indexed);
    expect(eachRight((i) => i.events.length > 0 && i.sessions.length > 0)).toEqual(each(() => true));
    expect(eachRight((i) => i.files.map((f) => f.path))).toEqual(each((id) => transcriptsOf(id, place)));
  });
  // A test starts from a right index whatever the one before it left.
  beforeEach(async () => {
    if (isDeepStrictEqual(await eachIndexed((i) => i), eachRight((i) => i))) return;
    agents.forEach(change);
    await pass();
  });

  /** The transcripts that can still be read change meanwhile, as a run does while its session is unreadable. */
  async function keepWhileLocked(paths: { id: string; path: string }[], mode: number, changed: boolean): Promise<void> {
    const before = each((id) => transcriptsOf(id, place).length);
    for (const { path } of paths) lock(path, mode);
    const readable = each((id) => new Set(transcriptsOf(id, place)));
    for (const { id, path } of paths) expect([path, readable[id]!.size < before[id]!]).toEqual([path, true]);
    if (changed) new Set(paths.map(({ id }) => id)).forEach(change);
    const kept = (indexed: Indexed, id: string): unknown => keptOf(indexed, id, (path) => !readable[id]!.has(path));
    for (let i = 0; i < 2; i++) {
      expect(await pass()).toMatchObject({ failed: 0 });
      expect(await eachIndexed(kept)).toEqual(eachRight(kept));
    }
    unlock();
    expect(await pass()).toMatchObject({ failed: 0 });
    expect(await eachIndexed(withoutEdits)).toEqual(eachRight(withoutEdits));
  }

  async function removedWhileGone(paths: { id: string; path: string }[]): Promise<void> {
    const all = each((id) => transcriptsOf(id, place));
    const cachesOf = (id: string, transcripts: string[]): string[] =>
      connectorOf(id).prepare ? transcripts.map((p) => world.server.ndjsonCache(id).path(p)) : [];
    paths.forEach(({ path }, i) => renameSync(path, join(sandboxHome(), `aside-${i}`)));
    try {
      const left = each((id) => transcriptsOf(id, place));
      const gone = each((id) => all[id]!.filter((path) => !left[id]!.includes(path)));
      for (const { id, path } of paths) expect([path, gone[id]!.length > 0]).toEqual([path, true]);
      expect(await pass()).toMatchObject({ failed: 0 });
      const now = await eachIndexed((i) => i);
      expect(each((id) => now[id]!.files.map((f) => f.path))).toEqual(left);
      expect(each((id) => new Set(now[id]!.events.map((e) => e.file_path)))).toEqual(each((id) => new Set(left[id])));
      expect(each((id) => new Set(now[id]!.sessions.map((s) => s.id)))).toEqual(each((id) => new Set(now[id]!.events.map((e) => e.session_id))));
      expect(each((id) => cachesOf(id, gone[id]!).filter(existsSync))).toEqual(each(() => []));
      expect(each((id) => cachesOf(id, left[id]!).filter((path) => !existsSync(path)))).toEqual(each(() => []));
    } finally {
      paths.forEach(({ path }, i) => renameSync(join(sandboxHome(), `aside-${i}`), path));
    }
    expect(await pass()).toMatchObject({ failed: 0 });
    expect(await eachIndexed(withoutEdits)).toEqual(eachRight(withoutEdits));
  }

  // Two roots of an agent can have one parent.
  const distinct = (all: { id: string; path: string }[]): { id: string; path: string }[] =>
    all.filter(({ path }, i) => all.findIndex((other) => other.path === path) === i);
  const foldersAt = (pick: (folders: string[]) => string | undefined): { id: string; path: string }[] =>
    distinct(agents.flatMap((id) => foldersOf(id, place).map(pick).flatMap((path) => (path ? [{ id, path }] : []))));
  const indexFiles = (): { id: string; path: string }[] =>
    agents.filter((id) => id in INDEX_FILES).map((id) => ({ id, path: join(rootsOf(id, place)[0]!.path, INDEX_FILES[id]!) }));

  if (place === 'on this machine') {
    it('have no folder above the levels that are tested here', () => {
      expect(foldersAt((folders) => folders[LEVELS.length - 1]).length).toBeGreaterThan(0);
      expect(foldersAt((folders) => folders[LEVELS.length])).toEqual([]);
    });
  }

  it.runIf(chmodStopsReads).each(LOCKED[place])('stay as they were while %s cannot be read, and after that', async (_, pick) => {
    await keepWhileLocked(foldersAt(pick), 0o000, false);
    // The folder can be listed, but nothing in it can be opened or have its size read.
    await keepWhileLocked(foldersAt(pick), 0o444, true);
  });

  it.runIf(chmodStopsReads)('stay as they were while the file that names them cannot be read, and after that', () =>
    keepWhileLocked(indexFiles(), 0o000, false));

  it.each<[string, (folders: string[]) => string]>([
    ['the folder of a transcript', (folders) => folders[0]!],
    ['the folder of the root', (folders) => folders.at(-1)!],
  ])('are removed when %s is gone', (_, pick) => removedWhileGone(foldersAt(pick)));

  it('are removed when the file that names them is gone', () => removedWhileGone(indexFiles()));

  it.runIf(chmodStopsReads)('leave others of the agent to be added and removed while a folder cannot be read', async () => {
    const several = agents.filter((id) => id !== 'opencode');
    const named = indexFiles().filter(({ path }) => basename(path) === 'index.jsonl').map(({ path }) => ({ path, content: readFileSync(path) }));
    for (const id of several) lock(dirname(transcriptsOf(id, place)[0]!));
    await pass();
    const locked = await eachIndexed((indexed) => indexed);
    expect(each((id) => locked[id]!.files)).toEqual(eachRight((indexed) => indexed.files));
    const paths = several.map((id, i) =>
      writeAgentSession(id as SyncedAgent, rootsOf(id, place)[0]!.path, { sessionId: `7777777${i}-0000-4000-8000-000000000000`, cwd: '/golden/new' }));
    expect(await pass()).toEqual({ reindexed: several.length, failed: 0 });
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    expect(await eachIndexed((i) => i.files.length)).toEqual(each((id) => locked[id]!.files.length + (several.includes(id) ? 1 : 0)));
    paths.forEach((path) => rmSync(path));
    for (const { path, content } of named) writeFileSync(path, content);
    expect(await pass()).toMatchObject({ failed: 0 });
    expect(await eachIndexed((indexed) => indexed)).toEqual(locked);
  });
}

beforeAll(async () => {
  writeAgents();
  await pass();
});
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => world.server.closeConnection());
