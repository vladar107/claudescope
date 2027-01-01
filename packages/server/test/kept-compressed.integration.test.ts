import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compressRollout, GARBAGE, overwrite, packedPath, restoreRollout } from './compressed-rollout-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { writeAgentSession, writeCodexSubagentPair } from './mirror-fixture.js';
import {
  detailOf, emptySandbox, factOf, factsOf, filesBelow, forgetKeepSettings, keep, KEPT, keptIds, keptState, sessionIds, settle, shown, start, stop, turnsOf, withKept,
  type Shown, type World,
} from './kept-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

sandboxUser();
let world: World | undefined;
let w: World;
let clockMs = 0;

const root = envDir('CODEX_SESSIONS_DIR');
/** One session with a subagent in a file of its own, and one without. */
let parent: string;
let child: string;
let single: string;
let all: string[];

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (world) await stop(world);
  emptySandbox();
  clockMs = 0;
  ({ parent, child } = writeCodexSubagentPair(root, { parentId: 'with-run', childId: 'the-run' }));
  single = writeAgentSession('codex', root, { sessionId: 'single' });
  all = [parent, child, single];
  all.forEach(bumpMtime);
  keep(true);
  w = world = await start();
});
afterEach(() => {
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (world) await stop(world);
});

const linkOf = (path: string): string => join(KEPT, 'codex', 'sessions', path.slice(root.length + 1));
const storedAt = (path: string): string => (existsSync(path) ? path : packedPath(path));
const sizeOf = (paths: string[]): number => paths.reduce((sum, path) => sum + statSync(path).size, 0);
const everyOne = (): boolean => true;

const LOOKS = ['after a restart', 'after an hour'] as const;
type Look = (typeof LOOKS)[number];
/** Both make the server look through all kept files. */
async function look(how: Look): Promise<void> {
  if (how === 'after a restart') {
    w = world = await start(w);
  } else {
    clockMs += 3_600_001;
    const now = performance.timeOrigin;
    vi.spyOn(Date, 'now').mockImplementation(() => Math.floor(now + performance.now()) + clockMs);
  }
  await settle(w);
}

/** Without the size of the files, which a compressed rollout need not tell. */
const withoutSizes = (value: Shown): unknown => JSON.parse(JSON.stringify(value, (key, v: unknown) => (/size_?bytes/i.test(key) ? undefined : v)));
const expectShown = async (step: string, expected: Shown): Promise<void> => {
  expect([step, withoutSizes(await shown(w))]).toEqual([step, withoutSizes(expected)]);
};
/** That kept/ has one link for each of these files, and nothing else. */
function expectLinks(step: string, paths: string[]): void {
  expect([step, filesBelow(KEPT)]).toEqual([step, paths.map(linkOf).sort()]);
  for (const path of paths) expect([step, factOf(linkOf(path))]).toEqual([step, factOf(path)]);
}

const HEADERS = [true, false].map((sized) => ({ sized }));
const looked = LOOKS.flatMap((how) => HEADERS.map((h) => ({ how, ...h })));

describe('a rollout that Codex compresses in place', () => {
  const which: [string, () => string[]][] = [
    ['all', () => all],
    ['only the parent', () => [parent]],
    ['only the run', () => [child]],
  ];
  it.each(looked.flatMap((c) => which.map(([files, of]) => ({ ...c, files, of }))))(
    'is not deleted, and the link becomes that of the compressed file $how ($files, size in the header: $sized)',
    async ({ how, sized, of }) => {
      await settle(w);
      const before = await shown(w);
      expect(Object.keys(before.list)).toEqual(['single', 'with-run']);
      expect(before.details['with-run']!.subagents.map((r) => r.agentId)).toEqual(['the-run']);
      for (const { resume } of Object.values(before.details)) expect(resume).toBeDefined();
      for (const path of of()) compressRollout(path, { sized });
      const stored = all.map(storedAt);
      const facts = factsOf(stored);
      await settle(w);
      await expectShown('compressed', before);
      expect(await keptState(w)).toMatchObject({ sessions: 0, usedBytes: 0 });
      for (const step of [how, 'again']) {
        await look(how);
        await expectShown(step, before);
        expectLinks(step, stored);
        expect([step, await keptState(w)]).toEqual([step, { enabled: true, sessions: 0, usedBytes: 0, waiting: 0, failures: [] }]);
        expect(factsOf(stored)).toEqual(facts);
      }
    },
  );

  it.each(looked)('is kept with the same content when the compressed file is deleted $how (size in the header: $sized)', async ({ how, sized }) => {
    await settle(w);
    const before = await shown(w);
    for (const path of all) compressRollout(path, { sized });
    await look(how);
    const packed = all.map(packedPath);
    const facts = packed.map(factOf);
    const size = sizeOf(packed);
    for (const path of packed) rmSync(path);
    for (const step of ['deleted', 'after a rebuild', 'after a restart']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      await settle(w);
      await expectShown(step, withKept(before, everyOne));
      expect([step, await keptState(w)]).toMatchObject([step, { sessions: 2, usedBytes: size }]);
      expect([step, packed.map((path) => factOf(linkOf(path)))]).toEqual([step, facts]);
      expect([step, filesBelow(KEPT)]).toEqual([step, packed.map(linkOf).sort()]);
    }
    const res = await w.app.inject({ method: 'DELETE', url: '/api/kept/sessions/with-run' });
    expect([res.statusCode, res.json()]).toMatchObject([200, { sessions: 1, usedBytes: statSync(linkOf(packedPath(single))).size }]);
    expect(filesBelow(KEPT)).toEqual([linkOf(packedPath(single))]);
    expect((await w.app.inject({ method: 'DELETE', url: '/api/kept' })).json()).toMatchObject({ sessions: 0, usedBytes: 0 });
    expect(filesBelow(KEPT)).toEqual([]);
    expect(await sessionIds(w)).toEqual([]);
  });

  it.each([false, true])('is read from the links with its run, which the agent still has (the run is compressed too: %s)', async (both) => {
    await settle(w);
    const before = await shown(w);
    for (const path of both ? [parent, child] : [parent]) compressRollout(path);
    await look('after a restart');
    const size = sizeOf([packedPath(parent)]);
    rmSync(packedPath(parent));
    for (const step of ['deleted', 'after a rebuild', 'after a restart']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      await settle(w);
      await expectShown(step, withKept(before, ({ id }) => id === 'with-run'));
      expect([step, await keptState(w)]).toMatchObject([step, { sessions: 1, usedBytes: size }]);
    }
  });

  const between = ['without a pass', 'with a pass', 'while the server is off'] as const;
  it.each(between)('is kept from the plain link when it is deleted before the next look at the kept files (%s)', async (when) => {
    await settle(w);
    const before = await shown(w);
    const facts = all.map(factOf);
    const size = sizeOf(all);
    if (when === 'while the server is off') await w.server.closeConnection();
    for (const path of all) compressRollout(path);
    if (when === 'with a pass') await settle(w);
    for (const path of all) rmSync(packedPath(path));
    if (when === 'while the server is off') w = world = await start(w);
    for (const step of ['deleted', 'after a rebuild', 'after a restart']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      await settle(w);
      await expectShown(step, withKept(before, everyOne));
      expect([step, await keptState(w)]).toMatchObject([step, { sessions: 2, usedBytes: size }]);
      expect([step, filesBelow(KEPT), all.map((path) => factOf(linkOf(path)))]).toEqual([step, all.map(linkOf).sort(), facts]);
    }
  });
});

describe('a rollout that Codex restores', () => {
  it.each(looked)('has the link of the plain file once its session continues ($how, size in the header: $sized)', async ({ how, sized }) => {
    await settle(w);
    for (const path of all) compressRollout(path, { sized });
    await look(how);
    expectLinks('compressed', all.map(packedPath));
    const turns = turnsOf(await detailOf(w, 'with-run')) as { main: string[] };
    restoreRollout(parent);
    const said = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'asked after the restore' }] };
    appendFileSync(parent, jsonl([{ type: 'response_item', timestamp: '2026-06-01T11:00:00.000Z', payload: said }]));
    bumpMtime(parent);
    await settle(w);
    const stored = [parent, packedPath(child), packedPath(single)];
    expectLinks('restored', stored);
    const after = await shown(w);
    expect(after.details['with-run']!.thread).toHaveLength(turns.main.length + 1);
    expect(JSON.stringify(after.details['with-run']!.thread)).toContain('asked after the restore');
    expect(await keptState(w)).toMatchObject({ sessions: 0, usedBytes: 0 });
    for (const path of stored) rmSync(path);
    await settle(w);
    await expectShown('deleted', withKept(after, everyOne));
  });

  it.each(LOOKS)('without a change has only the link of the plain file %s', async (how) => {
    await settle(w);
    const before = await shown(w);
    for (const path of all) compressRollout(path);
    await look(how);
    for (const path of all) restoreRollout(path);
    await settle(w);
    await expectShown('restored', before);
    await look(how);
    expectLinks(how, all);
    await expectShown(how, before);
  });

  it('is kept when it is deleted before the next look at the kept files', async () => {
    await settle(w);
    const before = await shown(w);
    for (const path of all) compressRollout(path);
    await look('after an hour');
    for (const path of all) restoreRollout(path);
    await settle(w);
    for (const path of all) rmSync(path);
    await settle(w);
    await expectShown('deleted', withKept(before, everyOne));
    await w.server.rebuildIndex();
    await settle(w);
    await expectShown('after a rebuild', withKept(before, everyOne));
  });
});

describe('a compressed rollout that is damaged', () => {
  const damages: [string, (good: Buffer) => Buffer][] = [
    ['cut', (good) => good.subarray(0, Math.floor(good.length / 2))],
    ['garbage', () => GARBAGE],
  ];
  const cases = damages.flatMap(([damage, of]) => looked.map((c) => ({ damage, of, ...c })));

  it.each(cases)('leaves the plain link, which keeps the session when it is deleted ($damage, $how, size in the header: $sized)', async ({ of, how, sized }) => {
    await settle(w);
    const before = await shown(w);
    const facts = all.map(factOf);
    for (const path of all) {
      compressRollout(path, { sized });
      overwrite(packedPath(path), of(readFileSync(packedPath(path))));
    }
    await settle(w);
    for (const step of [how, 'again']) {
      await look(how);
      expect([step, filesBelow(KEPT), all.map((path) => factOf(linkOf(path)))]).toEqual([step, all.map(linkOf).sort(), facts]);
      expect([step, await sessionIds(w), await keptIds(w)]).toEqual([step, ['single', 'with-run'], []]);
    }
    for (const path of all) rmSync(packedPath(path));
    await settle(w);
    await expectShown('deleted', withKept(before, everyOne));
    await w.server.rebuildIndex();
    await settle(w);
    await expectShown('after a rebuild', withKept(before, everyOne));
  });

  it.each(cases)('has its own link once it can be read ($damage, $how, size in the header: $sized)', async ({ of, how, sized }) => {
    await settle(w);
    const before = await shown(w);
    const good = all.map((path) => {
      compressRollout(path, { sized });
      const content = readFileSync(packedPath(path));
      overwrite(packedPath(path), of(content));
      return content;
    });
    await look(how);
    all.forEach((path, i) => overwrite(packedPath(path), good[i]!));
    await look(how);
    expectLinks('repaired', all.map(packedPath));
    await expectShown('repaired', before);
  });
});

describe('the setting', () => {
  it.each(HEADERS.flatMap((h) => [true, false].map((indexed) => ({ ...h, indexed }))))(
    'links a rollout that is compressed already when it is turned on (size in the header: $sized, in the index: $indexed)',
    async ({ sized, indexed }) => {
      keep(false);
      await settle(w);
      const before = await shown(w);
      for (const path of all) compressRollout(path, { sized });
      await settle(w);
      expect(filesBelow(KEPT)).toEqual([]);
      keep(true);
      if (!indexed) await w.server.rebuildIndex();
      await settle(w);
      const packed = all.map(packedPath);
      expectLinks('turned on', packed);
      await expectShown('turned on', before);
      for (const path of packed) rmSync(path);
      await settle(w);
      await expectShown('deleted', withKept(before, everyOne));
    },
  );

  it.each([false, true])('leaves no link of a compressed rollout when it is turned off (the kept files were looked at: %s)', async (seen) => {
    await settle(w);
    const before = await shown(w);
    for (const path of all) compressRollout(path);
    if (seen) await look('after an hour');
    const facts = factsOf(all.map(packedPath));
    keep(false);
    await settle(w);
    expect(filesBelow(KEPT)).toEqual([]);
    expect(factsOf(all.map(packedPath))).toEqual(facts);
    await expectShown('turned off', before);
  });
});
