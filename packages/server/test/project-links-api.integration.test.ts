import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ProjectMeta, ProjectSource } from '@claudescope/shared';
import { mirrorRoot, sandboxEnv, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-links-api-');

const { failNextFinalizeForTests, getLastPass, reindex } = await import('../src/data/indexing/index.js');
const { MAX_PROJECT_LINK_PATH, readProjectLinkRules, setProjectLinkRule } = await import('../src/data/projects/links.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { projectIdFromCwd } = await import('../src/data/projects/id.js');
const { localMachine } = await import('../src/machine.js');
const { PROJECT_MAP_PATH } = await import('../src/config.js');

const M1 = randomUUID();
const REMOTE_HOME = '/home/remote-user';
const REMOTE_FOO = `${REMOTE_HOME}/src/foo`;
const REMOTE_OTHER = '/srv/checkouts/foo-renamed';
const REMOTE_SOLO = '/srv/solo';
const LOCAL_FOO = join(homedir(), 'src', 'foo');
const LOCAL_BAR = join(homedir(), 'src', 'bar');
const M2 = randomUUID();
const LOCAL_SAME = join(homedir(), 'src', 'same');

let app: FastifyInstance;

beforeAll(async () => {
  const local = box.localRoots['claude-code'];
  writeAgentSession('claude-code', local, { sessionId: 'loc-foo', cwd: LOCAL_FOO });
  writeAgentSession('claude-code', local, { sessionId: 'loc-bar', cwd: LOCAL_BAR });
  writeAgentSession('claude-code', local, { sessionId: 'loc-same', cwd: LOCAL_SAME });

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

async function projects(): Promise<ProjectMeta[]> {
  const res = await app.inject({ method: 'GET', url: '/api/projects' });
  expect(res.statusCode).toBe(200);
  return res.json() as ProjectMeta[];
}

const byCwd = (list: ProjectMeta[], cwd: string): ProjectMeta | undefined => list.find((p) => p.cwd === cwd);

const put = (payload: unknown) =>
  app.inject({
    method: 'PUT',
    url: '/api/project-links',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

const del = (params: Record<string, string>) =>
  app.inject({ method: 'DELETE', url: `/api/project-links?${new URLSearchParams(params).toString()}` });

const remote = (cwd: string, extra: Partial<ProjectSource> = {}): ProjectSource => ({
  machineId: M1,
  machineName: 'laptop',
  isLocal: false,
  cwd,
  ...extra,
});

describe('sources', () => {
  it('is absent with one machine known', async () => {
    const list = await projects();
    expect(list.map((p) => p.cwd).sort()).toEqual([LOCAL_BAR, LOCAL_FOO, LOCAL_SAME].sort());
    for (const p of list) expect(p).not.toHaveProperty('sources');
  });

  it('lists every machine in each project once a second machine is known', async () => {
    writeMirrorMachine(box.mirrorDir, M1, JSON.stringify({ id: M1, name: 'laptop', home: REMOTE_HOME }));
    const root = mirrorRoot(box.mirrorDir, M1, 'claude-code');
    writeAgentSession('claude-code', root, { sessionId: 'rem-foo', cwd: REMOTE_FOO });
    writeAgentSession('claude-code', root, { sessionId: 'rem-other', cwd: REMOTE_OTHER });
    writeAgentSession('claude-code', root, { sessionId: 'rem-solo', cwd: REMOTE_SOLO });
    writeMirrorMachine(box.mirrorDir, M2, JSON.stringify({ id: M2, name: 'desktop', home: homedir() }));
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, M2, 'claude-code'), { sessionId: 'rem2-same', cwd: LOCAL_SAME });
    await reindex();

    const local = localMachine();
    const list = await projects();
    expect(byCwd(list, LOCAL_FOO)!.sources).toEqual([
      { machineId: local.id, machineName: local.name, isLocal: true, cwd: LOCAL_FOO },
      remote(REMOTE_FOO, { link: 'home-path' }),
    ]);
    expect(byCwd(list, LOCAL_BAR)!.sources).toEqual([
      { machineId: local.id, machineName: local.name, isLocal: true, cwd: LOCAL_BAR },
    ]);
    expect(byCwd(list, REMOTE_OTHER)!.sources).toEqual([remote(REMOTE_OTHER)]);
    expect(byCwd(list, REMOTE_SOLO)!.sources).toEqual([remote(REMOTE_SOLO)]);
    expect(byCwd(list, LOCAL_SAME)!.sources).toEqual([
      { machineId: local.id, machineName: local.name, isLocal: true, cwd: LOCAL_SAME },
      { machineId: M2, machineName: 'desktop', isLocal: false, cwd: LOCAL_SAME },
    ]);
  });
});

describe('PUT and DELETE /api/project-links', () => {
  it('links a differently named remote project and answers the local project id', async () => {
    const res = await put({ machineId: M1, remoteCwd: REMOTE_OTHER, localCwd: LOCAL_BAR });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ projectId: projectIdFromCwd(LOCAL_BAR) });

    const list = await projects();
    expect(byCwd(list, REMOTE_OTHER)).toBeUndefined();
    const bar = byCwd(list, LOCAL_BAR)!;
    expect(bar.sessionCount).toBe(2);
    expect(bar.sources).toContainEqual(remote(REMOTE_OTHER, { link: 'manual', rule: 'link' }));
  });

  it('keeps a home-path match separate and answers the remote project id', async () => {
    const res = await put({ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ projectId: projectIdFromCwd(REMOTE_FOO) });

    const list = await projects();
    expect(byCwd(list, LOCAL_FOO)!.sessionCount).toBe(1);
    expect(byCwd(list, REMOTE_FOO)!.sources).toEqual([remote(REMOTE_FOO, { rule: 'separate' })]);
  });

  it('DELETE restores the automatic match; a second DELETE has no rule to remove and runs no pass', async () => {
    const res = await del({ machineId: M1, remoteCwd: REMOTE_FOO });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ projectId: projectIdFromCwd(LOCAL_FOO) });
    expect(byCwd(await projects(), LOCAL_FOO)!.sources).toContainEqual(remote(REMOTE_FOO, { link: 'home-path' }));

    const pass = getLastPass();
    const again = await del({ machineId: M1, remoteCwd: REMOTE_FOO });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ projectId: projectIdFromCwd(LOCAL_FOO) });
    expect(getLastPass()).toBe(pass);
  });

  it('DELETE clears a stale rule whose machine is gone, and answers 200 with no pass when there is no rule', async () => {
    const gone = randomUUID();
    setProjectLinkRule(gone, '/srv/gone', LOCAL_FOO);
    const res = await del({ machineId: gone, remoteCwd: '/srv/gone' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ projectId: projectIdFromCwd('/srv/gone') });
    expect(readProjectLinkRules().rules.some((r) => r.machineId === gone)).toBe(false);

    const pass = getLastPass();
    const again = await del({ machineId: gone, remoteCwd: '/srv/gone' });
    expect(again.statusCode).toBe(200);
    expect(getLastPass()).toBe(pass);
  });
});

describe('a merge of projects that exist only on other machines', () => {
  const M3 = randomUUID();
  const PAIR_1 = `${REMOTE_HOME}/src/pair`;
  const PAIR_3 = '/Users/other-user/src/pair';
  const LOCAL_PAIR = join(homedir(), 'src', 'pair');
  const LOCAL_TRIO = join(homedir(), 'src', 'trio');
  const onM3 = (cwd: string, extra: Partial<ProjectSource> = {}) => remote(cwd, { machineId: M3, machineName: 'studio', ...extra });

  beforeAll(async () => {
    const root = (id: string) => mirrorRoot(box.mirrorDir, id, 'claude-code');
    writeMirrorMachine(box.mirrorDir, M3, JSON.stringify({ id: M3, name: 'studio', home: '/Users/other-user' }));
    writeAgentSession('claude-code', root(M1), { sessionId: 'rem-pair', cwd: PAIR_1 });
    writeAgentSession('claude-code', root(M3), { sessionId: 'rem3-pair', cwd: PAIR_3 });
    writeAgentSession('claude-code', root(M1), { sessionId: 'rem-trio', cwd: `${REMOTE_HOME}/src/trio` });
    writeAgentSession('claude-code', root(M2), { sessionId: 'rem2-trio', cwd: LOCAL_TRIO });
    await reindex();
  });

  it('is one project under the local home, with every remote in its sources', async () => {
    const list = await projects();
    const pair = byCwd(list, LOCAL_PAIR)!;
    expect(pair.id).toBe(projectIdFromCwd(LOCAL_PAIR));
    expect(pair.sessionCount).toBe(2);
    expect(pair.sources).toEqual([remote(PAIR_1, { link: 'home-path' }), onM3(PAIR_3, { link: 'home-path' })]);
    expect(byCwd(list, PAIR_1)).toBeUndefined();
    expect(byCwd(list, PAIR_3)).toBeUndefined();
  });

  it('reports no link for the remote already at the merged path', async () => {
    const trio = byCwd(await projects(), LOCAL_TRIO)!;
    expect(trio.sessionCount).toBe(2);
    expect(trio.sources).toEqual([
      { machineId: M2, machineName: 'desktop', isLocal: false, cwd: LOCAL_TRIO },
      remote(`${REMOTE_HOME}/src/trio`, { link: 'home-path' }),
    ]);
  });

  it('PUT keep-separate gives both remotes their own paths back, and DELETE merges them again', async () => {
    const res = await put({ machineId: M1, remoteCwd: PAIR_1, localCwd: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ projectId: projectIdFromCwd(PAIR_1) });
    const split = await projects();
    expect(byCwd(split, LOCAL_PAIR)).toBeUndefined();
    expect(byCwd(split, PAIR_1)!.sources).toEqual([remote(PAIR_1, { rule: 'separate' })]);
    expect(byCwd(split, PAIR_3)!.sources).toEqual([onM3(PAIR_3)]);

    const cleared = await del({ machineId: M1, remoteCwd: PAIR_1 });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ projectId: projectIdFromCwd(LOCAL_PAIR) });
    expect(byCwd(await projects(), LOCAL_PAIR)!.sessionCount).toBe(2);
  });
});

describe('invalid requests', () => {
  const long = `/${'x'.repeat(MAX_PROJECT_LINK_PATH)}`;
  const valid = () => ({ machineId: M1, remoteCwd: REMOTE_OTHER, localCwd: LOCAL_FOO });

  it.each([
    ['an unknown machine', /not a known machine/, () => ({ ...valid(), machineId: randomUUID() })],
    ['the local machine', /another machine/, () => ({ ...valid(), machineId: localMachine().id })],
    ['a remoteCwd that is no project of that machine', /not a project of that machine/, () => ({ ...valid(), remoteCwd: LOCAL_FOO })],
    ['a localCwd that is only a remote project', /not a project on this machine/, () => ({ ...valid(), localCwd: REMOTE_SOLO })],
    ['a localCwd that is no project', /not a project on this machine/, () => ({ ...valid(), localCwd: join(homedir(), 'src', 'nowhere') })],
    ['an oversized remoteCwd', /remoteCwd must be a path/, () => ({ ...valid(), remoteCwd: long })],
    ['an oversized localCwd', /localCwd \(or null\) must be a path/, () => ({ ...valid(), localCwd: long })],
    ['a numeric machineId', /machineId must be a machine id/, () => ({ ...valid(), machineId: 42 })],
    ['a missing localCwd', /localCwd \(or null\) must be a path/, () => ({ machineId: M1, remoteCwd: REMOTE_OTHER })],
    ['a numeric localCwd', /localCwd \(or null\) must be a path/, () => ({ ...valid(), localCwd: 7 })],
    ['an empty localCwd', /localCwd \(or null\) must be a path/, () => ({ ...valid(), localCwd: '' })],
    ['a keep-separate rule for a remote at a local project\'s own path', /always groups with it/, () => ({ machineId: M2, remoteCwd: LOCAL_SAME, localCwd: null })],
    ['a link of a remote at a local project\'s own path onto itself', /always groups with it/, () => ({ machineId: M2, remoteCwd: LOCAL_SAME, localCwd: LOCAL_SAME })],
    ['an array body', /body must be/, () => [valid()]],
    ['a null body', /body must be/, () => null],
  ])('PUT with %s is a 400 and saves nothing', async (_name, message, body) => {
    const before = readFileSync(PROJECT_MAP_PATH, 'utf8');
    const res = await put(body());
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(message);
    expect(readFileSync(PROJECT_MAP_PATH, 'utf8')).toBe(before);
  });

  it.each([
    ['a machineId that is no machine id', /must be a machine id/, () => ({ machineId: 'laptop', remoteCwd: REMOTE_OTHER })],
    ['the local machine', /another machine/, () => ({ machineId: localMachine().id, remoteCwd: REMOTE_OTHER })],
    ['no remoteCwd', /remoteCwd must be a path/, () => ({ machineId: M1 })],
    ['an oversized remoteCwd', /remoteCwd must be a path/, () => ({ machineId: M1, remoteCwd: long })],
  ])('DELETE with %s is a 400 and removes nothing', async (_name, message, params) => {
    const before = readFileSync(PROJECT_MAP_PATH, 'utf8');
    const res = await del(params());
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(message);
    expect(readFileSync(PROJECT_MAP_PATH, 'utf8')).toBe(before);
  });
});

describe('a regroup pass that fails', () => {
  it('answers 500 saying the rule is saved, and the next pass applies it', async () => {
    writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId: 'loc-late', cwd: LOCAL_BAR });
    failNextFinalizeForTests();
    const res = await put({ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: null });
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: string }).error).toMatch(/saved.*next index pass/);
    expect(readProjectLinkRules().rules).toContainEqual({ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: null });

    await reindex();
    expect(byCwd(await projects(), REMOTE_FOO)!.sources).toEqual([remote(REMOTE_FOO, { rule: 'separate' })]);
    expect((await del({ machineId: M1, remoteCwd: REMOTE_FOO })).statusCode).toBe(200);
  });
});

describe('a corrupt project-map.json', () => {
  it('refuses PUT and DELETE with a 409 and leaves the file as it was', async () => {
    const corrupt = '{"version": 1, "links": [ torn';
    writeFileSync(PROJECT_MAP_PATH, corrupt);
    try {
      const putRes = await put({ machineId: M1, remoteCwd: REMOTE_FOO, localCwd: null });
      expect(putRes.statusCode).toBe(409);
      expect((putRes.json() as { error: string }).error).toMatch(/project-map\.json.*fix or remove it/);
      const delRes = await del({ machineId: M1, remoteCwd: REMOTE_OTHER });
      expect(delRes.statusCode).toBe(409);
      expect(readFileSync(PROJECT_MAP_PATH, 'utf8')).toBe(corrupt);
    } finally {
      rmSync(PROJECT_MAP_PATH, { force: true });
    }
    expect(existsSync(PROJECT_MAP_PATH)).toBe(false);
  });
});
