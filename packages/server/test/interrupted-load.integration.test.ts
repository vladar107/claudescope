import { describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import {
  M1, M2, app, box, build, contents, each, expectIndexOf, expected, local, remote, restart, setLocals, settle, startWith,
  stopLoads, stopPass, useSessions,
} from './interrupted-load-fixture.js';

useSessions();

describe('a session that a local file and other machines have', () => {
  it('is indexed from the local file, else from the lowest machine id', async () => {
    const state = async (): Promise<unknown[]> => [
      ...(await app.rows(`
        SELECT s.title, p.pr_number, s.compaction_count, s.machine_id
        FROM sessions s JOIN pr_links p ON p.session_id = s.id WHERE s.id = 's00'`)),
      (await app.rows(`SELECT file_path FROM events WHERE session_id = 's00'`)).map((r) => r.file_path),
      (await app.rows(`SELECT file_path FROM shadowed_sessions WHERE session_id = 's00' ORDER BY 1`)).map((r) => r.file_path),
    ];
    const of = (path: string): string[] => [path, path];
    const [r1, r2] = [remote(M1, 0), remote(M2, 0)];
    const { localMachine } = await import('../src/machine.js');
    await startWith('gone');
    expect(await state()).toEqual([{ title: 's00 of m1', pr_number: 3, compaction_count: 1, machine_id: M1 }, of(r1), [r2]]);
    await startWith('holds s');
    expect(await state()).toEqual([
      { title: 's00 of local', pr_number: 1, compaction_count: 1, machine_id: localMachine().id }, of(local(0)), [r1, r2],
    ]);
    // The other tests accept a file without a read position, so an index that never has one would pass them.
    expect((await contents()).read_positions!.map((r) => r.file_path)).toEqual(expect.arrayContaining(each(local)));
  });
});

describe('a session of another machine, when the load of the local file that takes it stops at any write', () => {
  it.each([['a new', 'gone'], ['a known', 'holds x']] as const)('comes back after a crash, with %s local file deleted before the restart', async (_, before) => {
    const writes = await stopLoads('crash', before, 'holds s');
    setLocals('gone');
    await restart();
    await expectIndexOf('gone', writes);
  });

  it('comes back after a crash, with the local file deleted after a pass', async () => {
    const writes = await stopLoads('crash', 'gone', 'holds s');
    await restart();
    await expectIndexOf('holds s', writes);
    setLocals('gone');
    await expectIndexOf('gone', writes);
  });

  it('comes back in the same process, with the local file deleted while it waits for its retry', async () => {
    const writes = await stopLoads('failure', 'gone', 'holds s');
    await app.reindex();
    setLocals('gone');
    await expectIndexOf('gone', writes);
  });

  it('is left to the local file once its retry succeeds', async () => {
    const writes = await stopLoads('failure', 'gone', 'holds s');
    app.expireFailedLoadBackoffForTests();
    await expectIndexOf('holds s', writes);
  });
});

describe('a new transcript on the only machine, when its load stops at any write', () => {
  it.each(['a crash', 'a failure'])('leaves nothing behind once it is deleted, after %s', async (how) => {
    rmSync(box.mirrorDir, { recursive: true, force: true });
    await build([]);
    expect(expected.gone.sessions!.map((r) => r.id)).toEqual(['other']);
    setLocals('holds s');
    if (how === 'a crash') app.failNextFinalizeForTests();
    await stopPass((n) => n);
    if (how === 'a failure') await app.reindex();
    setLocals('gone');
    if (how === 'a crash') await restart();
    await settle();
    expect(await contents()).toEqual(expected.gone);
  });
});
