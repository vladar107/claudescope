import { describe, expect, it } from 'vitest';
import {
  RELEASED, app, contents, each, expectIndexOf, expected, maybeWithoutPositions, nameOf, restart, rowsNaming, setLocal,
  setLocals, settle, startWith, stopLoads, stopPass, useSessions,
} from './interrupted-load-fixture.js';

useSessions();

describe('a session of another machine, when the reload of the local file that no longer has it stops at any write', () => {
  it('comes back after a crash, with the local file deleted before the restart', async () => {
    const writes = await stopLoads('crash', 'holds s', 'holds x');
    setLocals('gone');
    await restart();
    await expectIndexOf('gone', writes);
  });

  it('comes back after a crash, with the local file deleted after a pass', async () => {
    const writes = await stopLoads('crash', 'holds s', 'holds x');
    await restart();
    await expectIndexOf('holds x', writes);
    setLocals('gone');
    await expectIndexOf('gone', writes);
  });

  it('comes back in the same process, with the local file deleted while it waits for its retry', async () => {
    const writes = await stopLoads('failure', 'holds s', 'holds x');
    await app.reindex();
    setLocals('gone');
    await expectIndexOf('gone', writes);
  });
});

describe('a session of another machine, when the removal of the local file that has it stops at any write', () => {
  it.each(['a crash', 'a failure'])('comes back after %s', async (how) => {
    await startWith('holds s');
    const writes: string[][] = each(() => []);
    // A failed removal ends the pass, so each write takes a pass of its own.
    for (let n = 0; ; n++) {
      setLocal(n, 'gone');
      if (how === 'a crash') app.failNextFinalizeForTests();
      writes[n] = (await stopPass(() => n, RELEASED))[n]!;
      if (how === 'a crash') await restart();
      await settle();
      const found = await contents();
      const [has, wants] = [found, maybeWithoutPositions(expected.gone, found)].map((c) => rowsNaming(c, nameOf(n)));
      expect(has, `write ${n}: ${writes[n]!.at(-1)}`).toEqual(wants);
      if (writes[n]!.length <= n) break;
    }
    expect(writes.filter((w) => w.length > 0).length).toBeGreaterThan(5);
  });
});
