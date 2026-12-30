import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AnalyticsResponse, ProjectMeta } from '@claudescope/shared';
import { mirrorRoot, rows, sandboxEnv, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-links-');

const { getLastPass, reindex, requestRelink } = await import('../src/data/indexing/index.js');
const { resetKnownMachinesForTests, seedKnownMachines } = await import('../src/data/projects/machines.js');
const { deleteProjectLinkRule, getProjectLinks, resetProjectLinksForTests, seedProjectLinks, setProjectLinkRule } =
  await import('../src/data/projects/links.js');
const { closeConnection, getConnection } = await import('../src/db/duckdb.js');
const { queryTerms, searchScoresSql } = await import('../src/db/search-query.js');
const { projectIdFromCwd } = await import('../src/data/projects/id.js');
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

  it('rebuilds sessions alone: no usage election and no search index update', async () => {
    const marker = 'zzrelinkmarker';
    const rankedHits = async () =>
      Number(
        (
          await rows(
            `SELECT count(*) AS n FROM (${searchScoresSql((await queryTerms(await getConnection(), marker)).terms)})`,
          )
        )[0]!.n,
      );
    const [{ text_content: text }] = (await rows(`SELECT text_content FROM events WHERE uuid = 'loc-foo-u1'`)) as [
      { text_content: string },
    ];
    await rows(`UPDATE events SET usage_canonical = FALSE WHERE uuid = 'loc-foo-a1'`);
    await rows(`UPDATE events SET text_content = '${marker}' WHERE uuid = 'loc-foo-u1'`);
    try {
      setProjectLinkRule(M1, REMOTE_FOO, null);
      await requestRelink();
      expect((await projectOf('rem-foo')).project).toBe(REMOTE_FOO);
      expect(await rows(`SELECT usage_canonical FROM events WHERE uuid = 'loc-foo-a1'`)).toEqual([{ usage_canonical: false }]);
      expect(await rankedHits()).toBe(0);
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

describe('two remote machines with the same project and no local session', () => {
  const M2 = randomUUID();
  const M3 = randomUUID();
  const HOMES: [string, string][] = [
    [M2, '/home/second-user'],
    [M3, '/Users/third-user'],
  ];
  const PAIR_2 = '/home/second-user/src/pair';
  const PAIR_3 = '/Users/third-user/src/pair';
  const LOCAL_PAIR = join(homedir(), 'src', 'pair');
  const pairProjects = async () => [(await projectOf('rem2-pair')).project, (await projectOf('rem3-pair')).project];

  beforeAll(async () => {
    for (const [id, home] of HOMES) writeMirrorMachine(box.mirrorDir, id, JSON.stringify({ id, name: id.slice(0, 4), home }));
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, M2, 'claude-code'), { sessionId: 'rem2-pair', cwd: PAIR_2 });
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, M3, 'claude-code'), { sessionId: 'rem3-pair', cwd: PAIR_3 });
    await reindex();
  });

  it('regroups an index written by the previous version, with no transcript changing', async () => {
    const rule = { machineId: M2, remoteCwd: '/home/second-user/src/other', localCwd: null };
    setProjectLinkRule(rule.machineId, rule.remoteCwd, rule.localCwd);
    await requestRelink();

    // The state the previous version left: raw paths, no links, and a digest without a resolver version.
    const entries = HOMES.map((e) => JSON.stringify(e)).sort();
    const ruleEntries = [JSON.stringify([rule.machineId, rule.remoteCwd, rule.localCwd])];
    const digest = createHash('sha256').update(JSON.stringify([entries, ruleEntries])).digest('hex');
    const links = [
      { machineId: M2, remoteCwd: PAIR_2, localCwd: null, link: null, rule: null },
      { machineId: M3, remoteCwd: PAIR_3, localCwd: null, link: null, rule: null },
    ];
    await rows(`UPDATE sessions SET project_cwd = cwd WHERE id IN ('rem2-pair', 'rem3-pair')`);
    await rows(`UPDATE meta SET value = '${JSON.stringify(links)}' WHERE key = 'project_links'`);
    await rows(`UPDATE meta SET value = '${digest}' WHERE key = 'project_links_inputs'`);
    await closeConnection();
    resetKnownMachinesForTests();
    resetProjectLinksForTests();
    await seedKnownMachines();
    await seedProjectLinks();
    expect(getProjectLinks()).toEqual(links);
    expect(await pairProjects()).toEqual([PAIR_2, PAIR_3]);

    expect((await reindex()).reindexed).toBe(0);
    expect(await pairProjects()).toEqual([LOCAL_PAIR, LOCAL_PAIR]);
    expect(getProjectLinks().map((l) => l.link)).toEqual(['home-path', 'home-path']);
  });

  it('keeps the project when a local session appears there later', async () => {
    expect(await pairProjects()).toEqual([LOCAL_PAIR, LOCAL_PAIR]);
    writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId: 'loc-pair', cwd: LOCAL_PAIR });
    await reindex();
    expect([...(await pairProjects()), (await projectOf('loc-pair')).project]).toEqual([LOCAL_PAIR, LOCAL_PAIR, LOCAL_PAIR]);
  });

  it('gives the remaining project its own path back when the other machine goes', async () => {
    rmSync(join(box.localRoots['claude-code'], LOCAL_PAIR.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true, force: true });
    rmSync(join(box.mirrorDir, M3), { recursive: true, force: true });
    await reindex();
    expect((await projectOf('rem2-pair')).project).toBe(PAIR_2);
  });
});
