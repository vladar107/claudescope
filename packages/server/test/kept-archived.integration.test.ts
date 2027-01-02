import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { archiveDirOf, archiveRollout, storedAt, treeOf, unarchiveRollout } from './archived-rollout-fixture.js';
import { compressRollout } from './compressed-rollout-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import {
  emptySandbox, factOf, filesBelow, forgetKeepSettings, keep, KEPT, keptIds, keptState, sessionIds, settle, shown, start, stop, withKept,
  type Shown, type World,
} from './kept-fixture.js';
import { writeAgentSession, writeCodexSubagentPair } from './mirror-fixture.js';
import { chmodStopsReads, lock, unlock } from './unreadable-fixture.js';

vi.setConfig({ testTimeout: 120_000 });
sandboxUser();
let w: World | undefined;

const root = envDir('CODEX_SESSIONS_DIR');
/** One session with a subagent in a file of its own, and one without. */
let parent: string;
let all: string[];

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (w) await stop(w);
  emptySandbox();
  const pair = writeCodexSubagentPair(root, { parentId: 'with-run', childId: 'the-run' });
  parent = pair.parent;
  all = [parent, pair.child, writeAgentSession('codex', root, { sessionId: 'single' })];
  all.forEach(bumpMtime);
  keep(true);
  w = await start();
});
afterEach(() => {
  unlock();
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (w) await stop(w);
});

/** A start makes the server look through all kept files. */
async function restart(): Promise<World> {
  w = await start(w);
  await settle(w);
  return w;
}
const withoutResume = ({ details, ...rest }: Shown): unknown => ({
  ...rest,
  details: Object.fromEntries(Object.entries(details).map(([id, { resume: _, ...page }]) => [id, page])),
});
const expectShown = async (step: string, expected: Shown): Promise<void> =>
  expect([step, withoutResume(await shown(w!))]).toEqual([step, withoutResume(expected)]);

/** The link has the path from before the archiving, and the name that the file has now. */
const linkOf = (path: string, stored: string): string => join(KEPT, 'codex', 'sessions', dirname(path).slice(root.length + 1), basename(stored));
function expectOneLinkEach(step: string): void {
  const stored = all.map(storedAt);
  const links = all.map((path, i) => linkOf(path, stored[i]!));
  expect([step, filesBelow(KEPT)]).toEqual([step, [...links].sort()]);
  expect([step, links.map(factOf)]).toEqual([step, stored.map(factOf)]);
  expect([step, stored.map((path) => statSync(path).nlink)]).toEqual([step, all.map(() => 2)]);
}

// That a compressed rollout without a link gets one is tested without the archive.
it.each([
  { form: 'plain', linked: true },
  { form: 'plain', linked: false },
  { form: 'compressed', linked: true },
])('archiving a $form rollout is no deletion, but deleting it from the archive is (linked before: $linked)', async ({ form, linked }) => {
  keep(linked);
  await settle(w!);
  const before = await shown(w!);
  expect(Object.keys(before.list)).toEqual(['single', 'with-run']);
  if (form === 'compressed') for (const path of all) compressRollout(path);

  for (const step of ['archived', 'brought back', 'archived again']) {
    all.forEach(step === 'brought back' ? unarchiveRollout : archiveRollout);
    const tree = treeOf(dirname(root));
    keep(true);
    await settle(w!);
    await expectShown(step, before);
    await restart();
    await expectShown(step, before);
    expect([step, await keptState(w!)]).toEqual([step, { enabled: true, sessions: 0, usedBytes: 0, waiting: 0, failures: [] }]);
    expectOneLinkEach(step);
    expect([step, treeOf(dirname(root))]).toEqual([step, tree]);
  }

  for (const path of all) rmSync(storedAt(path));
  await settle(w!);
  await expectShown('deleted', withKept(before, () => true));
  await restart();
  await expectShown('after a restart', withKept(before, () => true));
  expect(await keptState(w!)).toMatchObject({ sessions: 2 });
});

it('a session is kept with its run when only its main rollout is deleted from the archive', async () => {
  await settle(w!);
  const before = await shown(w!);
  all.forEach(archiveRollout);
  await settle(w!);
  rmSync(storedAt(parent));
  await settle(w!);
  await expectShown('deleted', withKept(before, ({ id }) => id === 'with-run'));
  await w!.server.rebuildIndex();
  await settle(w!);
  await expectShown('after a rebuild', withKept(before, ({ id }) => id === 'with-run'));
});

it.skipIf(!chmodStopsReads)('no session counts as deleted while the archive cannot be read', async () => {
  await settle(w!);
  all.forEach(archiveRollout);
  lock(archiveDirOf(parent));
  await settle(w!);
  await restart();
  expect([await sessionIds(w!), await keptIds(w!)]).toEqual([['single', 'with-run'], []]);
});
