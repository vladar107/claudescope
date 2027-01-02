import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import { FAKE_SECRETS, githubToken, longJsonWebToken } from '../../shared/test/fake-secrets.js';
import { envDir, putLines } from './golden-fixtures/shared.js';
import { bootApp, type App, type Row } from './index-upgrade-fixture.js';
import { mirrorRoot, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const TITLE_LIMIT = 80;
const SOURCE_LIMIT = 4096;
const STORED = `Rotate ${githubToken()}`;

const write = (id: string, content: string, extra: object[] = []): string =>
  putLines(join(envDir('CLAUDE_PROJECTS_DIR'), 'enc-titles', `${id}.jsonl`), [
    { type: 'user', uuid: `${id}-1`, parentUuid: null, sessionId: id, timestamp: '2026-07-01T10:00:00.000Z', cwd: '/tmp/titles', isSidechain: false, message: { role: 'user', content } },
    ...extra,
  ]);

/** Eight characters of the secret stand before the limit, too few for any known format. */
const crossing = (secret: string, limit: number): string => {
  const line = 'Use this one: ';
  const before = limit - 8;
  const injected = limit === SOURCE_LIMIT ? '<context>\n'.repeat(Math.floor((before - line.length) / 10)) : '';
  return `${injected}${line.padStart(before - injected.length, 'x')}${secret} and then go on with the rest`;
};
const secrets = Object.entries(FAKE_SECRETS).map(([kind, [secret]]) => ({ kind, secret: secret! }));
const cases = secrets.flatMap(({ kind, secret }) => [TITLE_LIMIT, SOURCE_LIMIT].map((limit) => ({ id: `${kind}-${limit}`, limit, secret })));

const LONG = {
  'long-two': `id ${longJsonWebToken(8500)} access ${longJsonWebToken(8500, 1)} why`,
  'long-three': `id ${longJsonWebToken(6000)} access ${longJsonWebToken(6000, 1)} refresh ${longJsonWebToken(6000, 2)} why`,
  'long-one': `id ${longJsonWebToken(20_000)} why`,
};

const MACHINE = randomUUID();
const REMOTE_HOME = '/home/remote-user';
const LOCAL_PROJECT = join(homedir(), 'src', 'linked');

let app: App;
const restart = async (): Promise<void> => {
  await app.close();
  app = await bootApp(600_000);
};
const titles = (): Promise<Row[]> => app.rows('SELECT id, title, title_derived FROM sessions ORDER BY id');
const files = (): Promise<Row[]> => app.rows('SELECT * FROM files ORDER BY path');

beforeAll(async () => {
  for (const { id, limit, secret } of cases) write(id, crossing(secret, limit));
  write('stored', 'hello', [{ type: 'ai-title', sessionId: 'stored', aiTitle: STORED }]);
  for (const [id, content] of Object.entries(LONG)) write(id, content);
  const mirror = join(process.env.CLAUDESCOPE_HOME!, 'mirror');
  writeMirrorMachine(mirror, MACHINE, JSON.stringify({ id: MACHINE, name: 'laptop', home: REMOTE_HOME }));
  writeAgentSession('claude-code', mirrorRoot(mirror, MACHINE, 'claude-code'), { sessionId: 'remote', cwd: `${REMOTE_HOME}/src/linked` });
  writeAgentSession('claude-code', envDir('CLAUDE_PROJECTS_DIR'), { sessionId: 'linked', cwd: LOCAL_PROJECT });
  app = await bootApp(600_000);
  await app.reindex();
});
afterAll(() => app.close());

it.each([TITLE_LIMIT, SOURCE_LIMIT])('no part of a token that crosses character %i of the first message is in the title', async (limit) => {
  const title = new Map((await titles()).map((r) => [r.id, r]));
  for (const { id, secret } of cases.filter((c) => c.limit === limit)) {
    const row = title.get(id)!;
    expect(row, id).toMatchObject({ title: expect.stringContaining('Use this one: '), title_derived: true });
    const start = secret.replace(/^Bearer /, '').slice(0, 4);
    expect(String(row.title).split('Use this one: ')[1], id).not.toContain(start);
  }
});

it.each(Object.keys(LONG))('no part of a token that is longer than the text that is read is in the title (%s)', async (id) => {
  const title = String((await titles()).find((r) => r.id === id)!.title);
  expect(title).toMatch(/^id\b/);
  expect(title).not.toContain('eyJ');
  expect(title).not.toMatch(/[A-Za-z0-9]{20}/);
});

it('leaves a stored title as it is', async () => {
  expect(await titles()).toContainEqual({ id: 'stored', title: STORED, title_derived: false });
});

describe('an index from a version that cut a token in the title', () => {
  let fresh: Row[];
  let read: Row[];
  let sessions: Row[];
  const SESSIONS = 'SELECT * FROM sessions ORDER BY id';

  beforeAll(async () => {
    sessions = await app.rows(SESSIONS);
    expect(sessions.find((r) => r.id === 'remote'), 'the remote project is linked').toMatchObject({ project_cwd: LOCAL_PROJECT });
    fresh = await titles();
    read = await files();
  });
  const age = async (): Promise<void> => {
    await app.run(`UPDATE sessions SET title = 'an old title' WHERE title_derived`);
    await app.run(`DELETE FROM meta WHERE key = 'title_revision'`);
    await restart();
    expect((await titles()).filter((r) => r.title === 'an old title')).toHaveLength(fresh.length - 1);
  };
  beforeEach(age);

  it('gets its titles again without a read of any transcript, and only once', async () => {
    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(await titles()).toEqual(fresh);
    expect(await files()).toEqual(read);

    await app.run(`UPDATE sessions SET title = 'derived once' WHERE title_derived`);
    const once = await titles();
    await app.reindex();
    expect(await titles(), 'after another pass').toEqual(once);
    await restart();
    await app.reindex();
    expect(await titles(), 'after another start').toEqual(once);
  });

  /**
   * Runs one pass in a process that dies at its write `n` to the index file, and returns the writes it tried. A death
   * at a write to the in-memory database leaves the same index as one at the next write to the file.
   */
  async function dieAtWrite(n: number): Promise<string[]> {
    const run = DuckDBConnection.prototype.run;
    const writes: string[] = [];
    const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
      if (/^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b(?![\sA-Z]*\bstage\.)/.test(sql)) {
        writes.push(sql.trim().replace(/\s+/g, ' ').slice(0, 80));
        if (writes.length > n) return Promise.reject(new Error('the process died'));
      }
      return run.call(this, sql, ...rest);
    });
    await app.reindex().catch(() => {});
    spy.mockRestore();
    return writes;
  }

  it('gets them on the next start when the process dies at any write of the upgrade, with every session in its project', async () => {
    const all = await dieAtWrite(Infinity);
    expect(all).toContainEqual(expect.stringContaining('UPDATE sessions SET title'));
    expect(all).toContainEqual(expect.stringContaining('UPDATE sessions SET project_cwd'));
    for (let n = 0; n < all.length; n++) {
      await age();
      await dieAtWrite(n);
      await restart();
      expect(await app.reindex(), all[n]).toMatchObject({ reindexed: 0, failed: 0 });
      expect(await app.rows(SESSIONS), all[n]).toEqual(sessions);
      expect(await files(), all[n]).toEqual(read);
    }
  });

  it('gets them also in a pass that reads a new transcript', async () => {
    write('added', 'one more');
    expect(await app.reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect((await titles()).filter((r) => r.id !== 'added')).toEqual(fresh);
  });
});
