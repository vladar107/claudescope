import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { DEFAULT_ROOT, writeAgentSession, type SyncedAgent } from './mirror-fixture.js';
import { chmodStopsReads, lock, unlock } from './unreadable-fixture.js';
import {
  claudePath, deleteSources, detailOf, emptySandbox, factOf, filesBelow, forgetKeepSettings, keep, KEPT, keptClaude, keptIds, keptPathOf, keptState, sessionIds, settle, shown, start, stop,
  syncedConnectors, transcriptsOf, writeClaude, writeClaudeRun, type World,
} from './kept-fixture.js';

const linking = vi.hoisted(() => ({ error: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const linkSync: typeof actual.linkSync = (from, to) => {
    if (linking.error) throw Object.assign(new Error(`${linking.error}: injected`), { code: linking.error });
    actual.linkSync(from, to);
  };
  return { ...actual, linkSync, default: { ...actual, linkSync } };
});

vi.setConfig({ testTimeout: 120_000 });

sandboxUser();
let world: World | undefined;
let w: World;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (world) await stop(world);
  emptySandbox();
  w = world = await start();
});
afterEach(() => {
  linking.error = '';
  unlock();
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (world) await stop(world);
});

it('a file system that refuses links gets no copies, is reported for each agent, and the sessions are indexed as without the setting', async () => {
  writeAgents();
  await settle(w);
  const before = await shown(w);
  await w.server.rebuildIndex();
  linking.error = 'EXDEV';
  keep(true);
  await settle(w);
  expect(await shown(w)).toEqual(before);
  const { failures, ...state } = await keptState(w);
  expect(state).toEqual({ enabled: true, sessions: 0, usedBytes: 0, waiting: 0 });
  // Antigravity has several source folders, and is listed once as well.
  const byAgent = (a: { connectorId: string }, b: { connectorId: string }): number => (a.connectorId < b.connectorId ? -1 : 1);
  expect(failures.sort(byAgent)).toEqual(syncedConnectors(w).map((c) => ({ connectorId: c.id, reason: 'EXDEV' })).sort(byAgent));
  const copies = filesBelow(KEPT);
  deleteSources(w);
  await settle(w);
  expect(await keptIds(w)).toEqual([]);
  expect(copies).toEqual([]);
});

it.each(['EXDEV', 'ENOTSUP'])('links the transcripts later, once a file system that refused with %s can', async (code) => {
  const { roots } = syncedConnectors(w).find(({ id }) => id === 'codex')!;
  writeClaudeRun('later', 'r1');
  const written = [writeClaude('later'), writeAgentSession('codex', roots()[0]!.path, { sessionId: 'later-too' })];
  linking.error = code;
  keep(true);
  await settle(w);
  expect((await keptState(w)).failures.map((f) => f.reason)).toEqual([code, code]);
  linking.error = '';
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now.call(Date) + 2 * 3_600_000);
  await settle(w);
  expect(await keptState(w)).toMatchObject({ waiting: 0, failures: [] });
  expect(transcriptsOf(w).map((t) => t.path)).toEqual(expect.arrayContaining(written));
  for (const t of transcriptsOf(w)) expect(factOf(keptPathOf(t, t.path))).toEqual(factOf(t.path));
});

it.runIf(chmodStopsReads)('reports the files of an agent that could not be linked, and links the others', async () => {
  const blocked = writeClaude('blocked');
  writeClaude('blocked-too');
  const other = claudePath('other', '-tmp-elsewhere');
  mkdirSync(dirname(keptClaude(blocked)), { recursive: true });
  lock(dirname(keptClaude(blocked)), 0o500);
  mkdirSync(dirname(other), { recursive: true });
  const { copyFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  copyFileSync(blocked, other);
  keep(true);
  await settle(w);
  expect(await sessionIds(w)).toEqual(['blocked', 'blocked-too']);
  expect(await keptState(w)).toMatchObject({ failures: [{ connectorId: 'claude-code', reason: 'EACCES', files: 2 }] });
  expect(existsSync(keptClaude(other))).toBe(true);
  expect(filesBelow(KEPT)).toEqual([keptClaude(other)]);
});

describe('a transcript that disappears while it is being linked', () => {
  // When it is linked does not change what happens once it is gone, so each has one of the two ways to disappear.
  it.each([
    { waited: false, companionsToo: true },
    { waited: true, companionsToo: false },
  ])('is kept for every agent, and no unfinished link is left (linked after its load: $waited, with its companions: $companionsToo)', async ({ waited, companionsToo }) => {
    const agents = syncedConnectors(w);
    const idOf = (agent: string): string => `gone-${agent}`;
    const paths = agents.flatMap(({ id: agent, roots }) => {
      const spec = { sessionId: idOf(agent), prompt: `prompt for ${idOf(agent)}` };
      if (agent === 'claude-code') return [writeClaude(spec.sessionId, [spec.prompt, 'done']), writeClaudeRun(spec.sessionId, 'r1')];
      const root = roots().find(({ name }) => name === DEFAULT_ROOT[agent as SyncedAgent])!;
      return [writeAgentSession(agent as SyncedAgent, root.path, spec)];
    });
    if (waited) await settle(w);
    keep(true);
    // The companions are asked for once the link of the transcript is staged.
    const staged: string[] = [];
    for (const { sync } of agents) {
      const companions = sync.companions;
      vi.spyOn(sync, 'companions').mockImplementation((path, root) => {
        if (!paths.includes(path) || !existsSync(path)) return companions(path, root);
        staged.push(...filesBelow(KEPT).filter((file) => file.endsWith('.next')));
        const files = companionsToo ? companions(path, root) : [];
        for (const file of [...files, path]) rmSync(file);
        return companionsToo ? files : companions(path, root);
      });
    }
    await settle(w);
    expect(paths.filter((path) => existsSync(path))).toEqual([]);
    expect(staged).toHaveLength(paths.length);
    await settle(w);
    expect(filesBelow(KEPT).filter((file) => file.endsWith('.next'))).toEqual([]);
    expect(await keptIds(w)).toEqual(agents.map(({ id }) => idOf(id)).sort());
    for (const { id: agent } of agents) {
      const { thread, subagents } = await detailOf(w, idOf(agent));
      expect([agent, JSON.stringify(thread).includes(`prompt for ${idOf(agent)}`)]).toEqual([agent, true]);
      expect([agent, subagents.map((r) => r.agentId)]).toEqual([agent, agent === 'claude-code' ? ['r1'] : []]);
    }
  });
});
