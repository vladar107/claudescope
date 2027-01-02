import { describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { findSecrets } from '@claudescope/shared';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';
import { idle, scanAll } from './index-upgrade-fixture.js';
import { ts } from './helpers.js';
import { writeMirrorMachine } from './mirror-fixture.js';
import {
  app, boot, expectFreshBuild, file, grow, hidden, line, M1, placesOf, prompt, put, restart, settle, shown,
  start, useScanWorlds, work, world,
} from './secret-scan-fixture.js';

useScanWorlds();

const warnings = (): string => vi.mocked(console.warn).mock.calls.map((c) => c.map(String).join(' ')).join('\n');

describe('what a scan finds', () => {
  it('names the message and the place of each secret, once', async () => {
    const secret = (n: number): string => githubToken(n);
    put(file('a'), [
      prompt('a', 'u-1', `use ${secret(1)}, I repeat ${secret(1)}`),
      line('a', 'a-1', 'assistant', [{ type: 'text', text: `I use ${secret(2)}` }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: `curl ${secret(3)}`, env: [{ KEY: secret(3) }] } }]),
      line('a', 'u-2', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: `ok\n${secret(4)}` }] }], { toolUseResult: { stdout: `ok\n${secret(4)}` } }),
      line('a', 'u-3', 'user', [{ type: 'tool_result', tool_use_id: 't2', content: 'cut' }], { toolUseResult: { stdout: secret(5) } }),
      { type: 'attachment', uuid: 'x-1', sessionId: 'a', timestamp: ts(50), cwd: '/tmp/proj', attachment: { type: 'file', content: `${secret(6)} ${secret(1)}` } },
    ]);
    await start();
    expect((await placesOf('a')).sort()).toEqual([
      'a-1: github-token in assistant', 'a-1: github-token in tool_input', 'u-1: github-token in user',
      'u-2: github-token in tool_output', 'u-3: github-token in tool_output', 'x-1: github-token in other',
    ]);
    expect((await shown('a')).scan).toEqual({ found: 6 });
    // The record that no message shows repeats the first secret, which counts only for its message.
    expect((await shown('a')).secrets.find((s) => s.place === 'other')!.masked).toBe(findSecrets(secret(6))[0]!.masked);
  });

  it('takes a prompt that was typed while Claude worked for words of the user', async () => {
    const queued = (uuid: string, prompt: unknown): object => ({
      type: 'attachment', uuid, sessionId: 'a', timestamp: ts(50), cwd: '/tmp/proj',
      rendered: [{ type: 'text', text: `The user sent: ${JSON.stringify(prompt)}` }], attachment: { type: 'queued_command', prompt },
    });
    put(file('a'), [prompt('a', 'u-1'), queued('q-1', `use ${githubToken()}`), queued('q-2', [{ type: 'text', text: `or ${anthropicKey()}` }])]);
    await start();
    expect((await placesOf('a')).sort()).toEqual(['q-1: github-token in user', 'q-2: anthropic-key in user']);
    expect((await shown('a')).scan).toEqual({ found: 2 });
  });

  it('counts two values that look the same once masked, but one that several strings repeat only once in each place', async () => {
    const url = (password: string): string => `postgres:${'//'}app:${password}@db.example.com/app`;
    const [one, two] = ['Xk4Qz81nWm', 'Yp7Rt52vLs'].map(url) as [string, string];
    const use = (input: object): object => ({ type: 'tool_use', id: 't1', name: 'Bash', input });
    put(file('a'), [
      line('a', 'a-1', 'assistant', [use({ from: one, to: two })]),
      line('a', 'a-2', 'assistant', [{ type: 'text', text: one }, { type: 'text', text: `again ${one}` }, use({ command: one, env: [one, `x ${one}`] })]),
    ]);
    await start();
    const secrets = (await shown('a')).secrets.map((s) => `${s.uuid} ${s.place} ${s.masked}`).sort();
    expect(secrets).toEqual([
      `a-1 tool_input postgres:${'//'}…`, `a-1 tool_input postgres:${'//'}… #2`,
      `a-2 assistant postgres:${'//'}…`, `a-2 tool_input postgres:${'//'}…`,
    ]);
  });

  it('includes a line with half of a surrogate pair, which DuckDB rejects', async () => {
    const half = '\ud83d';
    put(file('a'), [prompt('a', 'a-1', `${half} cut ${githubToken()}`), prompt('a', 'a-2', anthropicKey()), prompt('a', 'a-3', `\udd11 ${githubToken(2)}`)]);
    expect(readFileSync(file('a'), 'utf8')).toContain('\\ud83d cut');
    await start();
    expect((await app.rows(`SELECT DISTINCT uuid FROM secret_findings ORDER BY uuid`)).map((r) => r.uuid)).toEqual(['a-1', 'a-2', 'a-3']);
  });

  it('stores no value in the index beside the text of the messages', async () => {
    put(file('a'), [line('a', 'a-1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: `curl ${githubToken()}` } }])]);
    await start();
    expect((await shown('a')).scan).toEqual({ found: 1 });
    expect(JSON.stringify(await app.contents(), (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(githubToken());
  });
});

describe('a file that is not scanned', () => {
  const several = (): void => {
    for (const id of ['a', 'b', 'c']) put(file(id), [prompt(id, `${id}-1`, githubToken())]);
  };

  it('waits for the passes after the first one, which scan at least one file each', async () => {
    several();
    await boot(0);
    await app.reindex();
    expect(app.isIndexReady()).toBe(true);
    expect(await app.rows('SELECT * FROM secret_findings')).toEqual([]);
    for (let left = 3; left > 0; left--) {
      expect(app.hasUnscannedFiles()).toBe(true);
      const waiting = [];
      for (const id of ['a', 'b', 'c']) if ((await shown(id)).scan?.notScanned) waiting.push(id);
      expect(waiting).toHaveLength(left);
      await app.reindex();
    }
    expect(app.hasUnscannedFiles()).toBe(false);
    for (const id of ['a', 'b', 'c']) expect((await shown(id)).scan).toEqual({ found: 1 });
  });

  it('is scanned by the running app, also after a rebuild, without a timer', async () => {
    several();
    process.env.REINDEX_INTERVAL_MS = '0';
    await boot(0);
    app.lifecycle.startIndexer({ info: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger);
    await idle(app);
    expect(app.hasUnscannedFiles()).toBe(false);
    expect(await app.rows('SELECT * FROM secret_findings')).toHaveLength(3);

    const server = Fastify();
    await (await import('../src/routes/index.js')).registerRoutes(server);
    expect((await server.inject({ method: 'POST', url: '/api/index/rebuild' })).statusCode).toBe(202);
    await idle(app);
    expect(app.hasUnscannedFiles()).toBe(false);
    expect(await app.rows('SELECT * FROM secret_findings')).toHaveLength(3);
    await server.close();
  });

  it('does not hold up the data that a pass loaded, and changes the data version once more when it is scanned', async () => {
    several();
    await boot();
    await app.reindex();
    const first = app.getDataVersion();
    put(file('new'), [prompt('new', 'n-1', githubToken())]);
    const seen: number[] = [];
    world.onRecord = (id) => void (id === 'new' || seen.push(app.getDataVersion() - first));
    expect(await app.reindex()).toMatchObject({ reindexed: 1 });
    expect(seen).toEqual([1, 1, 1]);
    expect(app.getDataVersion() - first).toBe(2);
    await app.reindex();
    expect(app.getDataVersion() - first).toBe(2);
  });

  it('changes the data version also in a pass that only scans', async () => {
    several();
    await boot();
    await app.reindex();
    const first = app.getDataVersion();
    expect(await app.reindex()).toMatchObject({ reindexed: 0 });
    expect(app.getDataVersion() - first).toBe(1);
  });

  it('is scanned again when the patterns change, without being indexed again', async () => {
    several();
    await start();
    const before = await app.rows('SELECT * FROM secret_findings ORDER BY ALL');
    expect(before).toHaveLength(3);
    const index = async (): Promise<unknown> => [
      await app.rows('SELECT * FROM events ORDER BY ALL'), await app.rows('SELECT * FROM files ORDER BY ALL'), await app.rows('SELECT * FROM sessions ORDER BY ALL'),
    ];
    const indexed = await index();
    // As if the earlier patterns had found something else.
    await app.run(`UPDATE secret_scans SET revision = 'earlier'`);
    await app.run(`UPDATE secret_findings SET masked = 'earlier' WHERE session_id = 'a'`);
    await app.run(`DELETE FROM secret_findings WHERE session_id = 'b'`);
    await restart(0);

    await app.reindex();
    expect((await shown('a')).scan).toEqual({ found: 1, notScanned: true });
    expect((await shown('b')).scan).toEqual({ found: 0, notScanned: true });
    while (app.hasUnscannedFiles()) expect((await app.reindex()).reindexed).toBe(0);
    expect(await app.rows('SELECT * FROM secret_findings ORDER BY ALL')).toEqual(before);
    expect((await shown('b')).scan).toEqual({ found: 1 });
    expect(await index()).toEqual(indexed);
    await expectFreshBuild();
  });
});

describe('after every change the findings equal those of a fresh build', () => {
  it('when a transcript grows, is written anew and goes', async () => {
    put(file('a'), [prompt('a', 'a-1', githubToken(1)), prompt('a', 'a-2')]);
    put(file('b'), [prompt('b', 'b-1', githubToken(2))]);
    await start();
    grow(file('a'), prompt('a', 'a-3', anthropicKey()));
    await app.reindex();
    expect(await placesOf('a')).toEqual(['a-1: github-token in user', 'a-3: anthropic-key in user']);
    await expectFreshBuild();

    grow(file('a'), prompt('b', 'a-4', anthropicKey(5)));
    await app.reindex();
    expect((await shown('b')).scan).toEqual({ found: 2 });
    await expectFreshBuild();

    put(file('a'), [prompt('a', 'a-1', 'no more keys'), prompt('a', 'a-9', githubToken(7))]);
    await app.reindex();
    expect(await placesOf('a')).toEqual(['a-9: github-token in user']);
    await expectFreshBuild();

    rmSync(file('a'));
    await app.reindex();
    expect(await app.rows('SELECT DISTINCT file_path FROM secret_findings')).toEqual([{ file_path: file('b') }]);
    expect(await app.rows('SELECT file_path FROM secret_scans')).toEqual([{ file_path: file('b') }]);
    await expectFreshBuild();
  });

  it('when a transcript grows whose earlier lines were not scanned', async () => {
    put(file('a'), [prompt('a', 'a-1', githubToken())]);
    await boot(0);
    await app.reindex();
    grow(file('a'), prompt('a', 'a-2', anthropicKey()));
    // Newer, so the slice of this pass goes to it.
    put(file('b'), [prompt('b', 'b-1', githubToken(2))]);
    world.broken = githubToken(2);
    await app.reindex();
    expect(await shown('a')).toMatchObject({ scan: { found: 1, notScanned: true }, secrets: [{ uuid: 'a-2' }] });
    world.broken = null;
    await settle();
    expect(await shown('a')).toMatchObject({ scan: { found: 2 }, secrets: [{ uuid: 'a-1' }, { uuid: 'a-2' }] });
  });

  it('when a session has copies on two machines, of which one counts', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const [local, remote] = [file('s'), file('s', M1)];
    const copy = [prompt('s', 's-1', githubToken())];
    put(remote, [...copy, prompt('s', 's-2', anthropicKey()), prompt('r', 'r-1', githubToken(3))]);
    await start();
    expect((await shown('s')).scan).toEqual({ found: 2 });

    put(local, copy);
    await app.reindex();
    await settle();
    expect(await placesOf('s')).toEqual(['s-1: github-token in user']);
    expect(await app.rows(`SELECT file_path, session_id FROM secret_findings ORDER BY session_id`)).toEqual([
      { file_path: remote, session_id: 'r' }, { file_path: local, session_id: 's' },
    ]);
    await expectFreshBuild();

    await app.run(`UPDATE secret_scans SET revision = 'earlier'`);
    await restart();
    await app.reindex();
    await expectFreshBuild();

    rmSync(local);
    await app.reindex();
    await settle();
    expect((await shown('s')).scan).toEqual({ found: 2 });
    await expectFreshBuild();
  });
});

describe('an index that an earlier version of the app used, which does not know the tables of the scan', () => {
  /** The change is loaded, but the two tables stay as they were. */
  async function loadedByEarlierVersion(change: () => void): Promise<void> {
    const tables = ['secret_findings', 'secret_scans'];
    for (const t of tables) await app.run(`CREATE TEMP TABLE kept_${t} AS FROM ${t}`);
    change();
    await app.reindex();
    await settle();
    for (const t of tables) {
      await app.run(`DELETE FROM ${t}`);
      await app.run(`INSERT INTO ${t} FROM kept_${t}`);
      await app.run(`DROP TABLE kept_${t}`);
    }
    await restart();
    await app.reindex();
  }

  it.each<[string, () => void]>([
    ['added lines', () => grow(file('a'), prompt('a', 'a-2', anthropicKey()))],
    ['wrote a transcript anew', () => put(file('a'), [prompt('a', 'a-2', anthropicKey())])],
    ['loaded a new transcript', () => put(file('new'), [prompt('new', 'n-1', anthropicKey())])],
    ['removed a transcript', () => rmSync(file('a'))],
    ['gave a session to the copy of another machine, as the local one went', () => rmSync(file('s'))],
    ['took a session from the copy of another machine', () => put(file('t'), [prompt('t', 't-1', githubToken(4))])],
  ])('shows no session as clean and is repaired after it %s', async (_, change) => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    put(file('a'), [prompt('a', 'a-1', githubToken())]);
    put(file('s'), [prompt('s', 's-1', githubToken(2))]);
    put(file('s', M1), [prompt('s', 's-1', githubToken(2)), prompt('s', 's-2', anthropicKey(2))]);
    put(file('t', M1), [prompt('t', 't-1', githubToken(4)), prompt('t', 't-2', anthropicKey(4))]);
    await start();
    await loadedByEarlierVersion(change);
    expect(await hidden()).toEqual([]);
    await settle();
    await expectFreshBuild();
  });
});

describe('a scan that fails', () => {
  it('leaves the other files, its older findings and the pass alone, and is tried again later', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    put(file('a'), [prompt('a', 'a-1', githubToken())]);
    put(file('b'), [prompt('b', 'b-1', githubToken(2))]);
    await start();
    await app.run(`UPDATE secret_scans SET revision = 'earlier'`);
    await restart();
    world.broken = githubToken();
    await app.reindex();
    let passes = 0;
    for (; app.hasUnscannedFiles() && passes < 20; passes++) expect(await app.reindex()).toMatchObject({ failed: 0 });
    expect(passes).toBeLessThan(5);
    expect((await shown('a')).scan).toEqual({ found: 1, notScanned: true });
    expect((await shown('b')).scan).toEqual({ found: 1 });
    expect(warnings()).toContain(file('a'));
    expect(warnings()).not.toContain(githubToken());

    // Each failure makes it wait longer.
    const version = app.getDataVersion();
    const calls = (): number => vi.mocked(console.warn).mock.calls.length;
    const waits: number[] = [];
    for (let failure = 0; failure < 3; failure++) {
      const logged = calls();
      let waited = 0;
      for (; calls() === logged && waited < 7200; waited += 30) {
        now += 30_000;
        await app.reindex();
      }
      waits.push(waited);
    }
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[1]).toBeGreaterThan(waits[0]!);
    expect(waits[2]).toBeGreaterThan(waits[1]!);
    expect((await shown('a')).scan).toEqual({ found: 1, notScanned: true });
    expect(app.getDataVersion()).toBeGreaterThanOrEqual(version);

    world.broken = null;
    now += 24 * 3_600_000;
    await app.reindex();
    expect((await shown('a')).scan).toEqual({ found: 1 });
    await expectFreshBuild();
  });

  it('does not keep a transcript that grew out of the index', async () => {
    put(file('a'), [prompt('a', 'a-1', githubToken())]);
    await start();
    grow(file('a'), prompt('a', 'a-2', anthropicKey()));
    world.broken = anthropicKey();
    expect(await app.reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await app.rows(`SELECT uuid FROM events WHERE session_id = 'a' ORDER BY uuid`)).toEqual([{ uuid: 'a-1' }, { uuid: 'a-2' }]);
    expect(await shown('a')).toMatchObject({ scan: { found: 1, notScanned: true }, secrets: [{ uuid: 'a-1' }] });
    world.broken = null;
    await restart();
    await app.reindex();
    await settle();
    expect((await shown('a')).scan).toEqual({ found: 2 });
  });
});

describe('a scan that fails while its file is read in full', () => {
  it('keeps no older findings, as they can belong to messages that are gone', async () => {
    put(file('a'), [prompt('a', 'a-1', githubToken()), prompt('a', 'a-2')]);
    await start();
    world.broken = anthropicKey();
    put(file('a'), [prompt('a', 'a-9', anthropicKey())]);
    expect(await app.reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await shown('a')).toEqual({ scan: { found: 0, notScanned: true }, secrets: [] });
    world.broken = null;
    await restart();
    await app.reindex();
    await settle();
    expect(await placesOf('a')).toEqual(['a-9: anthropic-key in user']);
    await expectFreshBuild();
  });
});
