import { describe, expect, it } from 'vitest';
import { dirname } from 'node:path';
import { AGENT_FIXTURES } from './golden-fixtures/index.js';
import { bumpMtime } from './helpers.js';
import { chmodStopsReads, indexedOfEach, lock, startServer, unlock } from './unreadable-fixture.js';
import { fileOf, ids, isFile, pass, rules, transcriptsOf, world } from './unreadable-source-rules.js';

it('knows a fixture of every connector', () => {
  expect(ids.filter((id) => !(id in AGENT_FIXTURES))).toEqual([]);
});

describe('the sessions of every agent on this machine', () => {
  it.runIf(chmodStopsReads)('stay as they were after a restart in which no transcript can be read', async () => {
    const before = await indexedOfEach(ids);
    const paths = ids.flatMap((id) => transcriptsOf(id, 'on this machine'));
    paths.filter(isFile).forEach(bumpMtime);
    // The deepest first, as one folder may hold another.
    for (const folder of [...new Set(paths.map((p) => dirname(fileOf(p))))].sort((a, b) => b.length - a.length)) lock(folder);
    world.server = await startServer(world.server);
    expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
    expect(await indexedOfEach(ids)).toEqual(before);
    unlock();
    expect(await pass()).toEqual({ reindexed: paths.filter(isFile).length, failed: 0 });
    expect(await indexedOfEach(ids)).toEqual(before);
  });

  // Last, as it leaves the file edits of some sessions to be read again.
  rules('on this machine', ids);
});
