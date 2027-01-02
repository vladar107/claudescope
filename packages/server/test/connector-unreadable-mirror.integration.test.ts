import { beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { REMOTE_MACHINE } from './golden-fixtures/shared.js';
import { writeMirrorMachine } from './mirror-fixture.js';
import { chmodStopsReads, indexedOfEach, lock, unlock } from './unreadable-fixture.js';
import { machineDir, mirrorDir, pass, rootsOf, rules, syncedIds } from './unreadable-source-rules.js';

describe('the sessions of every agent on another machine', () => {
  beforeAll(async () => {
    writeMirrorMachine(mirrorDir, REMOTE_MACHINE, { id: REMOTE_MACHINE, name: 'laptop' });
    for (const id of syncedIds) {
      const mirrored = rootsOf(id, 'in a mirror');
      for (const [i, root] of rootsOf(id, 'on this machine').entries()) {
        mkdirSync(dirname(mirrored[i]!.path), { recursive: true });
        renameSync(root.path, mirrored[i]!.path);
      }
    }
    await pass();
  });

  it.runIf(chmodStopsReads).each([
    ['the machine', machineDir],
    ['all machines', mirrorDir],
  ])('stay as they were while the folder of %s cannot be read', async (_, folder) => {
    const before = await indexedOfEach(syncedIds);
    lock(folder);
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    expect(await indexedOfEach(syncedIds)).toEqual(before);
    unlock();
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  });

  // Last, as it leaves the file edits of some sessions to be read again.
  rules('in a mirror', syncedIds);
});
