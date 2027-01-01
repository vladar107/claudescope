import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { envDir, PNG_BASE64, sandboxHome } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import { rows, withThrowingDiscover } from './mirror-fixture.js';
import { chmodStopsReads, lock, unlock } from './unreadable-fixture.js';
import {
  deleteSources, deleteTranscript, factOf, factsOf, filesBelow, forgetKeepSettings, get, keep, KEPT, keptIds, keptPathOf, keptState, SANDBOX_DIRS, sessionsOf, settle, shown, start,
  stop, syncedConnectors, transcriptsOf, withKept, type Shown, type World,
} from './kept-fixture.js';

// Every test builds the index of all agents several times.
vi.setConfig({ testTimeout: 120_000 });

sandboxUser();
let world: World | undefined;
let w: World;
let before: Shown;
const home = envDir('CLAUDESCOPE_HOME');
const indexed = join(sandboxHome(), 'indexed');
const local = (id: string): boolean => before.list[id]!.machineName !== 'laptop';
const synced = (id: string): boolean => before.list[id]!.connectorId !== 'opencode';
const allKept = (): Shown => withKept(before, ({ id }) => local(id) && synced(id));

const copy = (from: string, to: string): void => {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true, preserveTimestamps: true });
};

// What a user sees with the setting off is what has to stay.
beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeWorld();
  w = await start();
  await settle(w);
  before = await shown(w);
  await stop(w);
  for (const dir of SANDBOX_DIRS) copy(join(sandboxHome(), dir), join(indexed, dir));
});
// Each test starts with an index from before the setting was turned on.
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (world) await stop(world);
  for (const dir of SANDBOX_DIRS) copy(join(indexed, dir), join(sandboxHome(), dir));
  keep(true);
  w = world = await start();
  await settle(w);
});
afterEach(() => {
  unlock();
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (world) await stop(world);
});

describe('the sessions of every agent', () => {
  it('have a fixture with a session of each agent, and are shown as before while the originals exist', async () => {
    expect(new Set(Object.values(before.list).map((s) => s.connectorId))).toEqual(new Set(w.server.connectors.map((c) => c.id)));
    expect(await shown(w)).toEqual(before);
    expect(await keptState(w)).toEqual({ enabled: true, sessions: 0, usedBytes: 0, waiting: 0, failures: [] });
  });

  it('are linked with their companions, as the same files, and nothing else is', () => {
    const transcripts = transcriptsOf(w);
    expect(new Set(transcripts.map((t) => t.connector.id))).toEqual(new Set(syncedConnectors(w).map((c) => c.id)));
    const links = transcripts.flatMap((t) => [t.path, ...t.companions].map((path) => [keptPathOf(t, path), path] as const));
    for (const [link, path] of links) expect([link, existsSync(link) && factOf(link)]).toEqual([link, factOf(path)]);
    // The records of several sessions are in one file, so that one is a copy.
    const shared = syncedConnectors(w).flatMap((connector) =>
      connector.roots().flatMap((root) => connector.sync.sharedFiles(root).map((path) => keptPathOf({ connector, root }, path))));
    expect(filesBelow(KEPT)).toEqual([...links.map(([link]) => link), ...shared].sort());
  });

  it('stay complete once the agents have deleted them, also after a restart and a rebuild', async () => {
    deleteSources(w);
    await settle(w);
    expect(await shown(w)).toEqual(allKept());
    w = world = await start(w);
    await settle(w);
    expect(await shown(w)).toEqual(allKept());
    await w.server.rebuildIndex();
    await settle(w);
    expect(await shown(w)).toEqual(allKept());
  });

  it('have their pages and images before the next pass has seen that they are deleted', async () => {
    const urls: string[] = [];
    for (const id of Object.keys(before.list).filter((s) => local(s) && synced(s))) {
      const page = JSON.stringify(await get(w, `/api/sessions/${encodeURIComponent(id)}?images=url`));
      urls.push(...[...page.matchAll(/"url":"(\/api\/sessions\/[^"]+)"/g)].map((m) => m[1]!));
    }
    expect(urls.length).toBeGreaterThan(2);
    deleteSources(w);
    expect(await shown(w)).toEqual(before);
    for (const url of urls) {
      const res = await w.app.inject({ method: 'GET', url });
      expect([url, res.statusCode, res.rawPayload.toString('base64')]).toEqual([url, 200, PNG_BASE64]);
    }
  });

  it('stay complete when the agents delete them while the app is not running and the index is lost', async () => {
    await stop(w);
    deleteSources(w);
    for (const name of ['index.duckdb', 'index.duckdb.wal', 'cache']) rmSync(join(home, name), { recursive: true, force: true });
    w = world = await start();
    await settle(w);
    expect(await shown(w)).toEqual(allKept());
  });

  it('leave the index as before when the setting is off', async () => {
    await stop(w);
    rmSync(KEPT, { recursive: true });
    forgetKeepSettings();
    w = world = await start();
    await settle(w);
    expect(existsSync(KEPT)).toBe(false);
    expect(await shown(w)).toEqual(before);
    deleteSources(w);
    await settle(w);
    expect(existsSync(KEPT)).toBe(false);
    // The copy of the other machine takes the place of the local one.
    expect((await sessionsOf(w)).filter((s) => s.machineName !== 'laptop').map((s) => s.connectorId).filter((id) => id !== 'opencode')).toEqual([]);
    expect(await keptIds(w)).toEqual([]);
  });

  it('show whole when only the files with their main thread are deleted', async () => {
    const mains = await rows('SELECT DISTINCT file_path, session_id FROM events WHERE NOT is_sidechain');
    const own = transcriptsOf(w).map((t) => t.path);
    const deleted = mains.filter((r) => own.includes(String(r.file_path)));
    deleted.forEach((r) => rmSync(String(r.file_path)));
    await settle(w);
    const sessions = new Set(deleted.map((r) => String(r.session_id)));
    // So that there is something left of some of them.
    expect(transcriptsOf(w).length).toBeGreaterThan(0);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => sessions.has(id)));
    await w.server.rebuildIndex();
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => sessions.has(id)));
  });

  it('hide a subagent whose file is deleted alone, and show it again once the main file is deleted too', async () => {
    const mains = new Set((await rows('SELECT DISTINCT file_path FROM events WHERE NOT is_sidechain')).map((r) => r.file_path));
    const children = transcriptsOf(w).filter((t) => !mains.has(t.path));
    expect(new Set(children.map((t) => t.connector.id)).size).toBeGreaterThan(2);
    const events = (await rows(`SELECT file_path, uuid FROM events ORDER BY ALL`)).filter((e) => !children.some((t) => t.path === e.file_path));
    children.forEach((t) => rmSync(t.path));
    for (const rebuild of [false, true]) {
      if (rebuild) await w.server.rebuildIndex();
      await settle(w);
      expect(await keptIds(w)).toEqual([]);
      expect(await rows('SELECT file_path, uuid FROM events ORDER BY ALL')).toEqual(events);
    }
    deleteSources(w);
    await settle(w);
    expect(await shown(w)).toEqual(allKept());
  });

  it('count again as those of the agent when the originals come back', async () => {
    const aside = join(sandboxHome(), 'aside');
    const roots = syncedConnectors(w).flatMap((c) => c.roots().map((r) => r.path));
    roots.forEach((path, i) => copy(path, join(aside, String(i))));
    try {
      deleteSources(w);
      await settle(w);
      expect((await keptIds(w)).length).toBeGreaterThan(0);
      roots.forEach((path, i) => copy(join(aside, String(i)), path));
      await settle(w);
      expect(await shown(w)).toEqual(before);
      // The links are those of the files that are there now.
      for (const t of transcriptsOf(w)) expect(factOf(keptPathOf(t, t.path))).toEqual(factOf(t.path));
      deleteSources(w);
      await settle(w);
      expect(await shown(w)).toEqual(allKept());
    } finally {
      rmSync(aside, { recursive: true, force: true });
    }
  });

  it('never have their files changed', async () => {
    const files = transcriptsOf(w).flatMap((t) => [t.path, ...t.companions].map((path) => [path, keptPathOf(t, path)] as const));
    const sources = syncedConnectors(w).flatMap((c) => c.roots().flatMap((r) => filesBelow(r.path)));
    const originals = factsOf(sources);
    await w.server.rebuildIndex();
    await settle(w);
    keep(false);
    await settle(w);
    expect(factsOf(sources)).toEqual(originals);
    keep(true);
    await settle(w);
    expect(factsOf(sources)).toEqual(originals);
    deleteSources(w);
    for (const on of [true, false]) {
      keep(on);
      await settle(w);
      await shown(w);
      expect(Object.fromEntries(files.map(([path, link]) => [path, factOf(link)]))).toEqual(Object.fromEntries(files.map(([path]) => [path, originals[path]])));
    }
  });

  it('lose their links when the setting is turned off, and those that were deleted stay', async () => {
    const gone = new Set(['cc-main', 'grok-main', 'session-260709-main', 'copilot-main', 'pi-main', '11111111-0000-4000-8000-000000000000']);
    const files = (await rows('SELECT path, session_id FROM files')).filter((r) => gone.has(String(r.session_id))).map((r) => String(r.path));
    expect(new Set((await rows('SELECT session_id FROM files')).map((r) => r.session_id)).size).toBeGreaterThan(gone.size);
    const deleted = transcriptsOf(w).filter((t) => files.includes(t.path));
    const links = deleted.flatMap((t) => [t.path, ...t.companions].map((path) => keptPathOf(t, path)));
    deleted.forEach(deleteTranscript);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => gone.has(id)));
    keep(false);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => gone.has(id)));
    expect(filesBelow(KEPT).filter((path) => !['index.jsonl', 'history.jsonl'].includes(basename(path)))).toEqual(links.sort());
    await w.server.rebuildIndex();
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => gone.has(id)));
  });

  it('do not come back after all kept ones are deleted', async () => {
    deleteSources(w);
    await settle(w);
    const res = await w.app.inject({ method: 'DELETE', url: '/api/kept' });
    expect([res.statusCode, res.json()]).toEqual([200, { enabled: true, sessions: 0, usedBytes: 0, waiting: 0, failures: [] }]);
    expect(filesBelow(KEPT)).toEqual([]);
    for (const rebuild of [false, true]) {
      if (rebuild) await w.server.rebuildIndex();
      await settle(w);
      const left = await sessionsOf(w);
      expect(left.filter((s) => s.kept)).toEqual([]);
      expect(new Set(left.filter((s) => s.machineName !== 'laptop').map((s) => s.connectorId))).toEqual(new Set(['opencode']));
    }
  });
});

describe('the cost of forks', () => {
  it('stays the same in every agent when the session that they were forked from is deleted', async () => {
    const pairs = await rows(
      `SELECT DISTINCT e.session_id AS fork, e.forked_from_session_id AS parent, f.connector_id AS agent
       FROM events e JOIN files f ON f.path = e.file_path WHERE e.forked_from_session_id IS NOT NULL`,
    );
    expect(new Set(pairs.map((p) => p.agent))).toEqual(new Set(['claude-code', 'codex', 'freehand']));
    const parents = new Set(pairs.map((p) => String(p.parent)));
    const files = await rows('SELECT path, session_id FROM files');
    const ofParents = new Set(files.filter((r) => parents.has(String(r.session_id))).map((r) => String(r.path)));
    transcriptsOf(w).filter((t) => ofParents.has(t.path)).forEach(deleteTranscript);
    await settle(w);
    const expected = withKept(before, ({ id }) => parents.has(id));
    expect(await shown(w)).toEqual(expected);
    await w.server.rebuildIndex();
    await settle(w);
    expect(await shown(w)).toEqual(expected);
  });
});

describe('a source that cannot be read', () => {
  const unchanged = async (links: Record<string, unknown>): Promise<void> => {
    expect(await keptIds(w)).toEqual([]);
    expect((await sessionsOf(w)).map((s) => s.id)).toEqual(Object.keys(before.list));
    expect(factsOf(filesBelow(KEPT))).toEqual(links);
  };

  it.runIf(chmodStopsReads).each([['listed', 0o000], ['opened', 0o444]])('is not a deleted one when its folder cannot be %s', async (_, mode) => {
    const links = factsOf(filesBelow(KEPT));
    for (const c of syncedConnectors(w)) for (const root of c.roots()) lock(root.path, mode);
    await settle(w);
    await unchanged(links);
    w = world = await start(w);
    await settle(w);
    await unchanged(links);
    unlock();
    await settle(w);
    expect(await shown(w)).toEqual(before);
  });

  it('is not a deleted one when its listing fails', async () => {
    const links = factsOf(filesBelow(KEPT));
    for (const { id } of syncedConnectors(w)) {
      await withThrowingDiscover(id, (path) => !path.startsWith(KEPT), async () => {
        await settle(w);
        await unchanged(links);
      });
    }
    await settle(w);
    expect(await shown(w)).toEqual(before);
  });

  it('keeps the kept sessions when it is the kept folder', async () => {
    deleteSources(w);
    await settle(w);
    const links = factsOf(filesBelow(KEPT));
    for (const { id } of syncedConnectors(w)) {
      await withThrowingDiscover(id, (path) => path.startsWith(KEPT), async () => {
        await w.server.reindex();
        expect((await sessionsOf(w)).map((s) => s.id).filter((s) => synced(s))).toEqual(Object.keys(before.list).filter(synced));
      });
    }
    await settle(w);
    expect(factsOf(filesBelow(KEPT))).toEqual(links);
    expect(await shown(w)).toEqual(allKept());
  });
});

it('takes the title that a session has last', async () => {
  const dir = join(envDir('GROK_SESSIONS_DIR'), '%2Fgolden%2Facme', 'grok-main');
  const next = join(dir, 'summary.next');
  writeFileSync(next, readFileSync(join(dir, 'summary.json'), 'utf8').replace('Rename the module', 'Renamed by the agent'));
  renameSync(next, join(dir, 'summary.json'));
  bumpMtime(join(dir, 'summary.json'));
  await settle(w);
  rmSync(dir, { recursive: true });
  await settle(w);
  const meta = (await sessionsOf(w)).find((s) => s.id === basename(dir));
  expect(meta).toMatchObject({ title: 'Renamed by the agent', kept: true });
});
