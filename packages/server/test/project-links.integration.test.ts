/**
 * Project links on a real index: a remote project at the same path under its
 * machine's home as a local project groups with it.
 *
 * The edges that matter:
 *   - a home that arrives with no transcript changing still links (the pass
 *     must finalize on a home change alone);
 *   - a rule change regroups through `requestRelink()` with no file changing,
 *     rebuilding `sessions` alone (no usage election, no FTS rebuild);
 *   - a rule saved just before a stop still regroups in the next process;
 *   - a torn `machine.json` keeps the last-known home, so the merge holds;
 *   - a fresh process serves the links from the boot seed and an idle pass;
 *   - a hand edit of `project-map.json` regroups on the next pass;
 *   - a malformed stored snapshot is filtered, never served;
 *   - the snapshot empties when the last remote machine goes.
 *
 * The local cwds are strings under the real home dir written into fixture
 * transcripts in a temp dir; nothing is created under the real home.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AnalyticsResponse, ProjectMeta } from '@claudescope/shared';
import { mirrorRoot, rows, sandboxEnv, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-links-');

const { getLastPass, reindex, requestRelink, resetKnownMachinesForTests, seedKnownMachines } = await import(
  '../src/data/index.js'
);
const { deleteProjectLinkRule, getProjectLinks, resetProjectLinksForTests, seedProjectLinks, setProjectLinkRule } =
  await import('../src/data/project-links.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { projectIdFromCwd } = await import('../src/data/project-id.js');
const { PROJECT_MAP_PATH } = await import('../src/config.js');

const M1 = randomUUID();
const REMOTE_HOME = '/home/remote-user';
const REMOTE_FOO = `${REMOTE_HOME}/src/foo`;
const REMOTE_SOLO = `${REMOTE_HOME}/src/solo`;
const LOCAL_FOO = join(homedir(), 'src', 'foo');
const LOCAL_BAR = join(homedir(), 'src', 'bar');

const machineJson = (home?: string): string => JSON.stringify({ id: M1, name: 'laptop', ...(home ? { home } : {}) });

let app: FastifyInstance;

beforeAll(async () => {
  const local = box.localRoots['claude-code'];
  const remote = mirrorRoot(box.mirrorDir, M1, 'claude-code');
  writeAgentSession('claude-code', local, { sessionId: 'loc-foo', cwd: LOCAL_FOO });
  writeAgentSession('claude-code', local, { sessionId: 'loc-bar', cwd: LOCAL_BAR });
  writeMirrorMachine(box.mirrorDir, M1, machineJson());
  writeAgentSession('claude-code', remote, { sessionId: 'rem-foo', cwd: REMOTE_FOO });
  writeAgentSession('claude-code', remote, { sessionId: 'rem-solo', cwd: REMOTE_SOLO });

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

async function projectOf(sessionId: string): Promise<{ project: string; cwd: string }> {
  const [r] = await rows(`SELECT project_cwd, cwd FROM sessions WHERE id = '${sessionId}'`);
  return { project: String(r!.project_cwd), cwd: String(r!.cwd) };
}

const linkOf = (remoteCwd: string) => getProjectLinks().find((l) => l.machineId === M1 && l.remoteCwd === remoteCwd);

describe('the home-path match', () => {
  it('links nothing while the remote machine has no home', async () => {
    expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
    expect(linkOf(REMOTE_FOO)).toMatchObject({ localCwd: null, link: null });
  });

  it('links once the home arrives, with no transcript changing', async () => {
    writeMirrorMachine(box.mirrorDir, M1, machineJson(REMOTE_HOME));
    expect((await reindex()).reindexed).toBe(0);
    expect(await projectOf('rem-foo')).toEqual({ project: LOCAL_FOO, cwd: REMOTE_FOO });
    expect((await projectOf('rem-solo')).project).toBe(REMOTE_SOLO);
    expect(linkOf(REMOTE_FOO)).toEqual({ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: LOCAL_FOO, link: 'home-path', rule: null });
    expect(linkOf(REMOTE_SOLO)).toMatchObject({ localCwd: null, link: null });
  });

  it("counts the remote session's cost in the local project, also under a machine filter", async () => {
    const [cost] = await rows(`SELECT total_cost_usd FROM sessions WHERE id = 'rem-foo'`);
    const remoteCost = Number(cost!.total_cost_usd);
    expect(remoteCost).toBeGreaterThan(0);

    const projects = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectMeta[];
    const foo = projects.find((p) => p.cwd === LOCAL_FOO)!;
    expect(foo.sessionCount).toBe(2);
    expect(projects.some((p) => p.cwd === REMOTE_FOO)).toBe(false);

    const id = projectIdFromCwd(LOCAL_FOO);
    const analytics = (await app.inject({ method: 'GET', url: `/api/analytics?project=${id}&machine=${M1}` })).json() as AnalyticsResponse;
    expect(analytics.totals.costUsd).toBeCloseTo(remoteCost, 10);
  });
});

describe('rules regroup through requestRelink()', () => {
  it('keep-separate splits the projects, a manual rule maps elsewhere, and deleting it restores the match', async () => {
    setProjectLinkRule(M1, REMOTE_FOO, null);
    await requestRelink();
    expect(getLastPass()?.reindexed).toBe(0);
    expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
    expect(linkOf(REMOTE_FOO)).toMatchObject({ localCwd: null, link: null, rule: 'separate' });

    setProjectLinkRule(M1, REMOTE_FOO, LOCAL_BAR);
    await requestRelink();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_BAR);
    expect(linkOf(REMOTE_FOO)).toMatchObject({ localCwd: LOCAL_BAR, link: 'manual', rule: 'link' });

    expect(deleteProjectLinkRule(M1, REMOTE_FOO)).toBe(true);
    await requestRelink();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });

  it('rebuilds sessions alone: no usage election and no FTS rebuild', async () => {
    const marker = 'zzrelinkmarker';
    const ftsHits = async () =>
      Number(
        (
          await rows(
            `SELECT count(*) AS n FROM (SELECT fts_main_events.match_bm25(doc_id, '${marker}') AS s FROM events) WHERE s IS NOT NULL`,
          )
        )[0]!.n,
      );
    const [{ text_content: text }] = (await rows(`SELECT text_content FROM events WHERE uuid = 'loc-foo-u1'`)) as [
      { text_content: string },
    ];
    // Planted behind the indexer's back: a full finalize would undo the first
    // and index the second; a regroup must do neither.
    await rows(`UPDATE events SET usage_canonical = FALSE WHERE uuid = 'loc-foo-a1'`);
    await rows(`UPDATE events SET text_content = '${marker}' WHERE uuid = 'loc-foo-u1'`);
    try {
      setProjectLinkRule(M1, REMOTE_FOO, null);
      await requestRelink();
      expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
      expect(await rows(`SELECT usage_canonical FROM events WHERE uuid = 'loc-foo-a1'`)).toEqual([{ usage_canonical: false }]);
      expect(await ftsHits()).toBe(0);
    } finally {
      await rows(`UPDATE events SET usage_canonical = TRUE WHERE uuid = 'loc-foo-a1'`);
      await rows(`UPDATE events SET text_content = '${text.replace(/'/g, "''")}' WHERE uuid = 'loc-foo-u1'`);
      deleteProjectLinkRule(M1, REMOTE_FOO);
      await requestRelink();
    }
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });

  it('a request made while a pass runs is served by a later pass', async () => {
    setProjectLinkRule(M1, REMOTE_FOO, null);
    const running = reindex();
    await requestRelink();
    await running;
    expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
    deleteProjectLinkRule(M1, REMOTE_FOO);
    await requestRelink();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });
});

describe('the last-known home', () => {
  it('keeps the merge while machine.json is torn', async () => {
    writeMirrorMachine(box.mirrorDir, M1, '{"id": "');
    // A relink forces the rebuild that would drop the link if the home were lost.
    await requestRelink();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
    writeMirrorMachine(box.mirrorDir, M1, machineJson(REMOTE_HOME));
    await reindex();
  });

  it('serves the links in a fresh process from the boot seed and an idle pass', async () => {
    await closeConnection();
    resetKnownMachinesForTests();
    resetProjectLinksForTests();
    await seedKnownMachines();
    await seedProjectLinks();
    expect(linkOf(REMOTE_FOO)).toMatchObject({ localCwd: LOCAL_FOO, link: 'home-path' });
    expect(linkOf(REMOTE_SOLO)).toMatchObject({ localCwd: null });
    expect((await reindex()).reindexed).toBe(0);
    expect(linkOf(REMOTE_FOO)).toMatchObject({ localCwd: LOCAL_FOO, link: 'home-path' });
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });

  it('regroups after a restart when a rule was saved but the relink never ran', async () => {
    setProjectLinkRule(M1, REMOTE_FOO, null);
    await closeConnection();
    resetKnownMachinesForTests();
    resetProjectLinksForTests();
    expect((await reindex()).reindexed).toBe(0);
    expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
    expect(linkOf(REMOTE_FOO)).toMatchObject({ rule: 'separate' });

    deleteProjectLinkRule(M1, REMOTE_FOO);
    await requestRelink();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });
});

describe('a hand edit of project-map.json', () => {
  it('regroups on the next pass with no transcript changing, including once a corrupt file is fixed', async () => {
    const writeMap = (links: unknown[]) => writeFileSync(PROJECT_MAP_PATH, JSON.stringify({ version: 1, links }));
    writeFileSync(PROJECT_MAP_PATH, '{ torn');
    await reindex();
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);

    writeMap([{ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: null }]);
    expect((await reindex()).reindexed).toBe(0);
    expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);

    writeMap([]);
    expect((await reindex()).reindexed).toBe(0);
    expect((await projectOf('rem-foo')).project).toBe(LOCAL_FOO);
  });
});

describe('the stored snapshot', () => {
  it('drops malformed entries at the boot seed, so /api/projects still answers', async () => {
    const good = { machineId: M1, remoteCwd: REMOTE_FOO, localCwd: LOCAL_FOO, link: 'home-path', rule: null };
    const planted = [good, null, 'x', { machineId: M1 }, { ...good, remoteCwd: REMOTE_SOLO, link: 'bogus' }];
    await rows(`INSERT OR REPLACE INTO meta (key, value) VALUES ('project_links', '${JSON.stringify(planted)}')`);
    resetProjectLinksForTests();
    await seedProjectLinks();
    expect(getProjectLinks()).toEqual([good]);
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(200);
    await requestRelink();
    expect(linkOf(REMOTE_SOLO)).toMatchObject({ localCwd: null });
  });

  it('empties when the last remote machine goes, also after a restart', async () => {
    rmSync(join(box.mirrorDir, M1), { recursive: true, force: true });
    await reindex();
    expect(getProjectLinks()).toEqual([]);
    expect(await rows(`SELECT value FROM meta WHERE key = 'project_links'`)).toEqual([{ value: '[]' }]);

    await closeConnection();
    resetKnownMachinesForTests();
    resetProjectLinksForTests();
    await seedKnownMachines();
    await seedProjectLinks();
    expect(getProjectLinks()).toEqual([]);
  });
});
