import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ExtensionCheck, ExtensionsResponse, InstalledSkill, SkillsResponse } from '@claudescope/shared';
import { bumpMtime, sleep, until } from './helpers.js';
import { mirrorRoot, sandboxEnv, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

interface Received {
  method: string;
  url: string;
  headers: string;
  body: string;
}
interface Answer {
  status?: number;
  body?: unknown;
}
type Handler = (key: string, res: ServerResponse) => Answer | void | Promise<Answer | void>;

let github: Received[] = [];
let skillsSh: Received[] = [];
let osv: Received[] = [];
let onRepo: Handler;
let onAudit: Handler;
let onOsv: Handler;

const PUBLIC: Answer = { body: { private: false } };
const verdict = (...statuses: string[]): Answer => ({
  body: { audits: statuses.map((status, i) => ({ provider: `p${i}`, status })) },
});

async function serve(log: () => Received[], keyOf: (r: Received) => string, handler: () => Handler): Promise<Server> {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const received = { method: req.method!, url: req.url!, headers: JSON.stringify(req.rawHeaders), body };
    log().push(received);
    const answer = await handler()(keyOf(received), res);
    if (res.destroyed) return;
    res.statusCode = answer?.status ?? 200;
    res.setHeader('content-type', 'application/json');
    res.end(typeof answer?.body === 'string' ? answer.body : JSON.stringify(answer?.body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

const AUDIT_PATH = '/api/v1/skills/audit/';
const auditKey = (r: Received) => r.url.replace(AUDIT_PATH, '').split('/').map(decodeURIComponent).join('/');
const servers = [
  await serve(() => github, (r) => r.url.replace('/repos/', ''), () => onRepo),
  await serve(() => skillsSh, auditKey, () => onAudit),
  await serve(() => osv, (r) => r.body, () => onOsv),
];
['GITHUB_API_URL', 'SKILLS_SH_API_URL', 'OSV_API_URL'].forEach((name, i) => {
  process.env[name] = `http://127.0.0.1:${(servers[i]!.address() as AddressInfo).port}`;
});

const box = sandboxEnv('claudescope-skill-audits-');
const work = realpathSync(box.work);
const HOME_ENV = ['HOME', 'USERPROFILE'];
const savedHome = HOME_ENV.map((k) => [k, process.env[k]] as const);
for (const k of HOME_ENV) process.env[k] = work;
const claudeRoot = join(work, '.claude', 'projects');
const codexRoot = join(work, '.codex', 'sessions');
process.env.CLAUDE_PROJECTS_DIR = claudeRoot;
process.env.CODEX_SESSIONS_DIR = codexRoot;

const { refreshSecurityChecks, withSkillSecurityChecks } = await import('../src/data/extensions/security/checks.js');
const { skillFolderName } = await import('../src/data/extensions/security/skills-lock.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

const ALPHA = join(work, 'src', 'planted-alpha');
const BETA = join(work, 'src', 'planted-beta');
const GAMMA = join(work, 'elsewhere', 'gamma');
const GAMMA_LINK = join(work, 'src', 'planted-gamma');
const REMOTE_ONLY = join(work, 'src', 'planted-remote');
const M1 = randomUUID();
const globalLock = join(work, '.agents', '.skill-lock.json');
const sharedSkills = join(work, '.agents', 'skills');
const claudeSkills = join(work, '.claude', 'skills');
const claudePlugins = join(work, '.claude', 'plugins');
const xdgState = join(work, 'xdg-state');
const auditsPath = join(box.home, 'skill-audits.json');
const osvPath = join(box.home, 'security-checks.json');

let app: FastifyInstance;
let logs = '';
let slotSpentAt = 0;

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

const writeSkill = (dir: string, name: string, description = 'does things'): void =>
  write(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`);

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, 'dir');
}

type LockEntries = Record<string, Record<string, unknown>>;
const from = (source: string, more: object = {}) => ({ source, sourceType: 'github', ...more });
const lockFile = (skills: LockEntries) => ({ version: 3, skills });

/** Installs skills into ~/.agents/skills under their own key and locks them. */
function installGlobal(skills: LockEntries): void {
  write(globalLock, lockFile(skills));
  for (const name of Object.keys(skills)) writeSkill(join(sharedSkills, name), name);
}

const configureMcp = (mcpServers: Record<string, unknown>): void => {
  write(join(work, '.claude', '.claude.json'), { mcpServers });
  bumpMtime(join(work, '.claude', '.claude.json'));
};

const turn = (on: boolean): void => {
  process.env.CLAUDESCOPE_SECURITY_CHECKS = on ? '1' : '0';
};

async function skills(): Promise<SkillsResponse> {
  const res = await app.inject({ method: 'GET', url: '/api/skills' });
  expect(res.statusCode).toBe(200);
  return res.json() as SkillsResponse;
}

interface Row extends InstalledSkill {
  agent: string;
}
const rowsOf = (res: SkillsResponse): Row[] =>
  res.agents.flatMap((a) =>
    [...a.skills, ...a.projects.flatMap((p) => p.skills)].map((s) => ({ ...s, agent: a.connectorId })),
  );

/** The verdict every row of that name agrees on. */
async function checkOf(name: string): Promise<ExtensionCheck> {
  const rows = rowsOf(await skills()).filter((s) => s.name === name);
  if (!rows[0]?.check) throw new Error(`${name} has no check`);
  for (const row of rows) expect(row.check).toEqual(rows[0].check);
  return rows[0].check;
}
const stateOf = async (name: string) => (await checkOf(name)).state;

const askedRepos = () => github.map((r) => r.url.replace('/repos/', '')).sort();
const askedSkills = () => skillsSh.map(auditKey).sort();
const forget = () => {
  github = [];
  skillsSh = [];
  osv = [];
};

interface Stored {
  schemaVersion: number;
  repos: Record<string, { checkedAt: unknown; isPublic: unknown }>;
  skills: Record<string, { checkedAt: unknown; audits: unknown }>;
}
const stored = () => JSON.parse(readFileSync(auditsPath, 'utf8')) as Stored;

const answerDefaults = (): void => {
  onRepo = () => PUBLIC;
  onAudit = () => verdict('pass');
  onOsv = (body) => ({ body: { results: (JSON.parse(body) as { queries: unknown[] }).queries.map(() => ({})) } });
};

function cleanDisk(): void {
  for (const path of [
    auditsPath,
    osvPath,
    join(box.home, 'settings.json'),
    join(work, '.agents'),
    claudeSkills,
    claudePlugins,
    join(work, '.codex', 'plugins'),
    xdgState,
    ...[ALPHA, BETA, GAMMA].flatMap((p) => ['.agents', '.claude', 'skills-lock.json'].map((n) => join(p, n))),
  ]) {
    rmSync(path, { recursive: true, force: true });
  }
  configureMcp({});
}

beforeAll(async () => {
  for (const root of [...Object.values(box.localRoots), claudeRoot, codexRoot, ALPHA, BETA, GAMMA, REMOTE_ONLY]) {
    mkdirSync(root, { recursive: true });
  }
  writeAgentSession('claude-code', claudeRoot, { sessionId: 'a1', cwd: ALPHA });
  writeAgentSession('claude-code', claudeRoot, { sessionId: 'b1', cwd: BETA });
  link(GAMMA, GAMMA_LINK);
  writeAgentSession('claude-code', claudeRoot, { sessionId: 'g1', cwd: GAMMA_LINK });
  writeMirrorMachine(box.mirrorDir, M1, { id: M1, name: 'laptop' });
  writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, M1, 'claude-code'), { sessionId: 'r1', cwd: REMOTE_ONLY });
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  app = Fastify({ logger: { stream: { write: (line: string) => void (logs += line) } } });
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

// The route starts at most one refresh a minute. Spending that slot on a frozen clock keeps
// pending rows from refreshing behind a test that drives the refresh itself. It stays spent until a test moves the clock.
async function spendRefreshSlot(): Promise<void> {
  if (Date.now() === slotSpentAt) return;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + HOUR });
  installGlobal({ warmup: from('acme/warmup') });
  await skills();
  await refreshSecurityChecks();
  expect(existsSync(auditsPath)).toBe(true);
  slotSpentAt = Date.now();
  cleanDisk();
}

beforeEach(async () => {
  turn(true);
  delete process.env.XDG_STATE_HOME;
  answerDefaults();
  cleanDisk();
  await spendRefreshSlot();
  forget();
  logs = '';
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  vi.useRealTimers();
  delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
  delete process.env.XDG_STATE_HOME;
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const [k, v] of savedHome) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(box.work, { recursive: true, force: true });
});

describe('opt-in', () => {
  it('asks nothing and shows nothing by default', async () => {
    delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
    installGlobal({ tool: from('acme/tools') });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await refreshSecurityChecks(T0)).toBeNull();
    const res = await skills();
    await sleep(50);
    expect(res.securityChecks).toBe(false);
    expect(rowsOf(res).map((s) => s.name)).toContain('tool');
    expect(rowsOf(res).filter((s) => 'check' in s)).toEqual([]);
    expect([...github, ...skillsSh]).toEqual([]);
    expect(existsSync(auditsPath)).toBe(false);
  });

  it('does not look up the local projects while off', async () => {
    const projects = vi.fn(async () => []);
    const res = await skills();
    turn(false);
    expect((await withSkillSecurityChecks(res, projects)).securityChecks).toBe(false);
    expect(projects).not.toHaveBeenCalled();
    turn(true);
    expect((await withSkillSecurityChecks(res, projects)).securityChecks).toBe(true);
    expect(projects).toHaveBeenCalled();
  });

  it('hides stored verdicts once turned off again', async () => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);
    expect((await skills()).securityChecks).toBe(true);
    expect(await stateOf('tool')).toBe('flagged');
    turn(false);
    const res = await skills();
    expect(res.securityChecks).toBe(false);
    expect(rowsOf(res).filter((s) => 'check' in s)).toEqual([]);
  });
});

describe('which lock entry describes a skill', () => {
  it('is found through a link from an agent dir, not by a shared name', async () => {
    installGlobal({ tool: from('acme/tools'), other: from('acme/tools') });
    link(join(sharedSkills, 'tool'), join(claudeSkills, 'tool'));
    writeSkill(join(claudeSkills, 'other'), 'other');
    await refreshSecurityChecks(T0);
    const rows = rowsOf(await skills());
    const claude = (name: string) => rows.find((s) => s.agent === 'claude-code' && s.name === name)!;
    const codex = (name: string) => rows.find((s) => s.agent === 'codex' && s.name === name)!;
    expect(claude('tool').sourcePath).toBe(join('~', '.claude', 'skills', 'tool'));
    expect(claude('tool').check).toMatchObject({ state: 'clear', skill: { source: 'acme/tools', slug: 'tool' } });
    expect(codex('tool').check).toEqual(claude('tool').check);
    expect(codex('other').check!.state).toBe('clear');
    expect(claude('other').check).toEqual({ state: 'uncheckable', reason: 'no-source' });
  });

  it('is found by the folder name the CLI derives from the key', async () => {
    write(globalLock, lockFile({ '..My  Cool_Skill: v1.2 (Näw)!-': from('acme/tools') }));
    writeSkill(join(sharedSkills, 'my-cool_skill-v1.2-n-w'), 'cool');
    await refreshSecurityChecks(T0);
    expect(await checkOf('cool')).toMatchObject({ state: 'clear', skill: { slug: 'my-cool_skill-v1.2-n-w' } });
    expect(askedSkills()).toEqual(['acme/tools/my-cool_skill-v1.2-n-w']);
  });

  it('names a renamed skill as its source does, still matching the local folder', async () => {
    installGlobal({ mine: from('acme/tools', { skillName: 'Upstream Name' }) });
    await refreshSecurityChecks(T0);
    expect(await checkOf('mine')).toMatchObject({
      state: 'clear',
      skill: { source: 'acme/tools', slug: 'upstream-name' },
      url: 'https://skills.sh/acme/tools/upstream-name',
    });
    expect(askedSkills()).toEqual(['acme/tools/upstream-name']);
  });

  it('comes from $XDG_STATE_HOME instead when that is set', async () => {
    installGlobal({ a: from('acme/default'), b: from('acme/default') });
    process.env.XDG_STATE_HOME = xdgState;
    write(join(xdgState, 'skills', '.skill-lock.json'), lockFile({ a: from('acme/xdg') }));
    await refreshSecurityChecks(T0);
    expect(askedRepos()).toEqual(['acme/xdg']);
    expect(await checkOf('a')).toMatchObject({ state: 'clear', skill: { source: 'acme/xdg' } });
    expect(await checkOf('b')).toEqual({ state: 'uncheckable', reason: 'no-source' });
  });

  it.each<[string, string | object]>([
    ['truncated JSON', '{"version":3,"skills":{"tool":{"source":"acme/to'],
    ['JSON null', 'null'],
    ['skills as a list', { skills: [from('acme/tools')] }],
    ['null entries', { skills: { tool: null } }],
  ])('is nobody in a broken lock file (%s)', async (_label, content) => {
    writeSkill(join(sharedSkills, 'tool'), 'tool');
    write(globalLock, content);
    await refreshSecurityChecks(T0);
    expect(await checkOf('tool')).toEqual({ state: 'uncheckable', reason: 'no-source' });
    expect(github).toEqual([]);
  });
});

describe('a project lock file', () => {
  const lockIn = (project: string, entries: LockEntries) => write(join(project, 'skills-lock.json'), lockFile(entries));

  it('gives every agent that lists the skill dir the same verdict, in that project only', async () => {
    for (const project of [ALPHA, BETA]) {
      writeSkill(join(project, '.agents', 'skills', 'shared'), 'shared');
      link(join(project, '.agents', 'skills', 'shared'), join(project, '.claude', 'skills', 'shared'));
    }
    lockIn(ALPHA, { shared: from('acme/tools') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);

    const checksIn = async (cwd: string) =>
      (await skills()).agents.flatMap((a) =>
        a.projects
          .filter((p) => p.project.cwd === cwd.replace(work, '~'))
          .flatMap((p) => p.skills.map((s) => ({ agent: a.connectorId, check: s.check }))),
      );
    const alpha = await checksIn(ALPHA);
    expect(alpha.map((r) => r.agent)).toEqual(expect.arrayContaining(['claude-code', 'codex', 'copilot']));
    expect(alpha[0]!.check).toMatchObject({ state: 'flagged', skill: { source: 'acme/tools', slug: 'shared' } });
    for (const row of alpha) expect(row.check).toEqual(alpha[0]!.check);
    const beta = await checksIn(BETA);
    expect(beta.map((r) => r.agent)).toEqual(alpha.map((r) => r.agent));
    for (const row of beta) expect(row.check).toEqual({ state: 'uncheckable', reason: 'no-source' });
  });

  it('is not read for a project only a remote machine points to', async () => {
    writeSkill(join(REMOTE_ONLY, '.agents', 'skills', 'far'), 'far');
    lockIn(REMOTE_ONLY, { far: from('acme/far') });
    await refreshSecurityChecks(T0);
    expect([...github, ...skillsSh]).toEqual([]);
  });

  it('works in a project reached through a link', async () => {
    writeSkill(join(GAMMA, '.agents', 'skills', 'own'), 'own');
    lockIn(GAMMA, { own: from('acme/tools') });
    await refreshSecurityChecks(T0);
    expect(await checkOf('own')).toMatchObject({ state: 'clear', skill: { source: 'acme/tools', slug: 'own' } });
  });

  describe('beside a link that leaves the project', () => {
    beforeEach(() => {
      onAudit = (key) => (key.startsWith('acme/bad/') ? verdict('fail', 'fail') : verdict('pass'));
    });

    it.each<[string, () => void]>([
      ['the skill', () => link(join(sharedSkills, 'tool'), join(ALPHA, '.agents', 'skills', 'tool'))],
      ['the skills dir', () => link(sharedSkills, join(ALPHA, '.agents', 'skills'))],
      ['the .agents dir', () => link(join(work, '.agents'), join(ALPHA, '.agents'))],
    ])('cannot replace the verdict of a home skill (%s linked)', async (_label, arrange) => {
      installGlobal({ tool: from('acme/bad') });
      arrange();
      lockIn(ALPHA, { tool: from('acme/good') });
      await refreshSecurityChecks(T0);
      expect(askedRepos()).toEqual(['acme/bad']);
      expect(askedSkills()).toEqual(['acme/bad/tool']);
      expect(await checkOf('tool')).toMatchObject({ state: 'flagged', severity: 'fail', skill: { source: 'acme/bad' } });
    });

    it.each([
      ['~/.agents/skills', () => join(sharedSkills, 'manual')],
      ['~/.claude/skills', () => join(claudeSkills, 'manual')],
      ['another project', () => join(BETA, '.agents', 'skills', 'manual')],
    ])('gives no source to an unlocked skill in %s', async (_label, dir) => {
      writeSkill(dir(), 'manual');
      link(dir(), join(ALPHA, '.agents', 'skills', 'manual'));
      writeSkill(join(ALPHA, '.agents', 'skills', 'own'), 'own');
      lockIn(ALPHA, { manual: from('acme/ignored'), own: from('acme/tools') });
      await refreshSecurityChecks(T0);
      expect(askedRepos()).toEqual(['acme/tools']);
      expect(askedSkills()).toEqual(['acme/tools/own']);
      expect(await checkOf('manual')).toEqual({ state: 'uncheckable', reason: 'no-source' });
      expect(await stateOf('own')).toBe('clear');
    });

    it('yields to the global lock on a project dir that both describe', async () => {
      const dir = join(ALPHA, '.agents', 'skills', 'tool');
      writeSkill(dir, 'tool');
      link(dir, join(sharedSkills, 'tool'));
      write(globalLock, lockFile({ tool: from('acme/bad') }));
      lockIn(ALPHA, { tool: from('acme/good') });
      await refreshSecurityChecks(T0);
      expect(await checkOf('tool')).toMatchObject({ state: 'flagged', skill: { source: 'acme/bad' } });
    });
  });

  const MIB = 1024 * 1024;
  const paddedLock = (size: number) => JSON.stringify(lockFile({ p: from('acme/tools') })).padEnd(size, ' ');

  it('is read up to 1 MiB and not beyond', async () => {
    writeSkill(join(ALPHA, '.agents', 'skills', 'p'), 'p');
    write(join(ALPHA, 'skills-lock.json'), paddedLock(MIB + 1));
    await refreshSecurityChecks(T0);
    expect(await checkOf('p')).toEqual({ state: 'uncheckable', reason: 'no-source' });
    expect(github).toEqual([]);

    write(join(ALPHA, 'skills-lock.json'), paddedLock(MIB));
    await refreshSecurityChecks(T0);
    expect(await stateOf('p')).toBe('clear');
  });

  it.skipIf(process.platform === 'win32').each([
    ['a device', () => '/dev/zero'],
    [
      'a FIFO',
      () => {
        const fifo = join(ALPHA, '.agents', 'fifo');
        execFileSync('mkfifo', [fifo]);
        return fifo;
      },
    ],
  ])('that links to %s yields nothing', async (_label, target) => {
    writeSkill(join(ALPHA, '.agents', 'skills', 'p'), 'p');
    symlinkSync(target(), join(ALPHA, 'skills-lock.json'));
    await refreshSecurityChecks(T0);
    expect(await checkOf('p')).toEqual({ state: 'uncheckable', reason: 'no-source' });
    expect(github).toEqual([]);
  });
});

describe('a source that is not a GitHub owner/repo', () => {
  it('is never sent anywhere', async () => {
    const sources = [
      ['git', 'acme/tools'],
      ['gitlab', 'acme/tools'],
      ['local', 'acme/tools'],
      ['well-known', 'acme/tools'],
      ['github', 'https://github.com/acme/tools'],
      ['github', 'git@github.com:acme/tools.git'],
      ['github', './acme'],
      ['github', '/acme/tools'],
      ['github', '../tools'],
      ['github', 'acme/..'],
      ['github', 'acme/.'],
      ['github', 'acme/tools/sub'],
      ['github', 'acme/tools/'],
      ['github', 'acme/../tools'],
      ['github', 'acme'],
      ['github', ''],
      ['github', 'acme/to ols'],
      ['github', ' acme/tools'],
      ['github', 'acme/tools\n'],
      ['github', '-acme/tools'],
      ['github', 'acme/tools?x=1'],
      ['github', 'acme/tools#main'],
      ['github', 'acme/%2e%2e'],
      ['github', 'acme\\tools'],
    ] as const;
    installGlobal(Object.fromEntries(sources.map(([sourceType, source], i) => [`tool${i}`, { source, sourceType }])));
    await refreshSecurityChecks(T0);
    expect([...github, ...skillsSh]).toEqual([]);
    for (const [i, source] of sources.entries()) {
      expect(await checkOf(`tool${i}`), source.join(' ')).toEqual({ state: 'uncheckable', reason: 'unsupported-source' });
    }
  });
});

describe('a plugin skill', () => {
  const root = join(claudePlugins, 'cache', 'mk', 'typesafe', '1.0.0');
  const LISTED = 'typesafe:typesafe-ai';
  const NO_SOURCE = { state: 'uncheckable', reason: 'no-source' };

  const marketplaces = (content: string | object) => write(join(claudePlugins, 'known_marketplaces.json'), content);
  const fromGithub = (repo: unknown) => ({ mk: { source: { source: 'github', repo } } });
  const pluginRow = async (name = LISTED) => {
    const row = rowsOf(await skills()).find((s) => s.agent === 'claude-code' && s.name === name);
    if (!row) throw new Error(`${name} is not listed`);
    return row;
  };

  beforeEach(() => {
    write(join(claudePlugins, 'installed_plugins.json'), {
      version: 2,
      plugins: { 'typesafe@mk': [{ scope: 'user', installPath: root, version: '1.0.0' }] },
    });
    writeSkill(join(root, 'skills', 'folder'), 'typesafe-ai');
  });

  it('is looked up in the repository of its marketplace, under its own name', async () => {
    marketplaces({ other: { source: { source: 'github', repo: 'acme/other' } }, ...fromGithub('typesafe-inc/Skills.repo_1') });
    writeSkill(join(root, 'skills', 'odd'), 'Odd Name!');
    onAudit = (key) => (key.endsWith('/typesafe-ai') ? verdict('fail', 'fail') : verdict('pass'));
    await refreshSecurityChecks(T0);

    expect(github.map((r) => [r.method, r.url, r.body])).toEqual([['GET', '/repos/typesafe-inc/Skills.repo_1', '']]);
    expect(skillsSh.map((r) => [r.method, r.url, r.body]).sort()).toEqual([
      ['GET', `${AUDIT_PATH}typesafe-inc%2FSkills.repo_1/odd-name`, ''],
      ['GET', `${AUDIT_PATH}typesafe-inc%2FSkills.repo_1/typesafe-ai`, ''],
    ]);
    const row = await pluginRow();
    expect(row.plugin).toEqual({ name: 'typesafe', marketplace: 'mk', version: '1.0.0', repo: 'typesafe-inc/Skills.repo_1' });
    expect(row.check).toMatchObject({
      state: 'flagged',
      severity: 'fail',
      skill: { source: 'typesafe-inc/Skills.repo_1', slug: 'typesafe-ai' },
      url: 'https://skills.sh/typesafe-inc/Skills.repo_1/typesafe-ai',
    });
    expect((await pluginRow('typesafe:Odd Name!')).check).toMatchObject({ state: 'clear', skill: { slug: 'odd-name' } });
  });

  it('of a private marketplace never reaches skills.sh', async () => {
    marketplaces(fromGithub('acme/internal'));
    onRepo = () => ({ status: 404 });
    await refreshSecurityChecks(T0);
    expect(askedRepos()).toEqual(['acme/internal']);
    expect(skillsSh).toEqual([]);
    expect((await pluginRow()).check).toMatchObject({ state: 'uncheckable', reason: 'private-source' });
  });

  it('nobody audited is "no-audit"', async () => {
    marketplaces(fromGithub('acme/market'));
    onAudit = () => ({ status: 404 });
    await refreshSecurityChecks(T0);
    expect((await pluginRow()).check).toMatchObject({ state: 'uncheckable', reason: 'no-audit' });
  });

  it('has the source its directory is locked to, if any, not the marketplace', async () => {
    marketplaces(fromGithub('acme/market'));
    installGlobal({ locked: from('acme/upstream') });
    link(join(sharedSkills, 'locked'), join(root, 'skills', 'locked'));
    await refreshSecurityChecks(T0);
    expect(askedSkills()).toEqual(['acme/market/typesafe-ai', 'acme/upstream/locked']);
    const row = await pluginRow('typesafe:locked');
    expect(row.plugin?.repo).toBe('acme/market');
    expect(row.check).toMatchObject({ state: 'clear', skill: { source: 'acme/upstream', slug: 'locked' } });
  });

  it.each<[string, string | object | undefined]>([
    ['no marketplaces file', undefined],
    ['truncated JSON', '{"mk":{"source":{"source":"github","repo":"acme/planted'],
    ['JSON null', 'null'],
    ['a list', [fromGithub('acme/planted').mk]],
    ['a null marketplace', { mk: null }],
    ['a marketplace without a source', { mk: { installLocation: '/planted' } }],
    ['a source that is a string', { mk: { source: 'acme/planted' } }],
    ['another marketplace only', { other: fromGithub('acme/planted').mk }],
    ['a directory source', { mk: { source: { source: 'directory', path: '/planted', repo: 'acme/planted' } } }],
    ['a git source', { mk: { source: { source: 'git', url: 'https://planted@h.test/x.git', repo: 'acme/planted' } } }],
    ['a url source', { mk: { source: { source: 'url', url: 'https://h.test/planted', repo: 'acme/planted' } } }],
    ['no repo', { mk: { source: { source: 'github', url: 'https://github.com/acme/planted' } } }],
  ])('has no repository with %s', async (_label, content) => {
    if (content !== undefined) marketplaces(content);
    await refreshSecurityChecks(T0);
    expect([...github, ...skillsSh]).toEqual([]);
    const row = await pluginRow();
    expect(row.plugin).toEqual({ name: 'typesafe', marketplace: 'mk', version: '1.0.0' });
    expect(row.check).toEqual(NO_SOURCE);
  });

  it('has no repository with a repo that is not a GitHub owner/repo', async () => {
    const repos: [string, unknown][] = [
      ['a numeric repo', 7],
      ['a repo in a list', ['acme/planted']],
      ['a URL', 'https://github.com/acme/planted'],
      ['a token', 'x-access-token:planted@github.com/acme/tools'],
      ['a token in the owner', 'planted@acme/tools'],
      ['an ssh address', 'git@github.com:acme/planted.git'],
      ['an extra segment', 'acme/tools/planted'],
      ['a query', 'acme/tools?token=planted'],
      ['a space', 'acme/planted tools'],
      ['a trailing newline', 'acme/planted\n'],
      ['a parent dir', 'acme/..'],
      ['a current dir', 'acme/.'],
      ['a leading dash', '-planted/tools'],
    ];
    const rootOf = (i: number): string => join(claudePlugins, 'cache', `mk${i}`, 'typesafe', '1.0.0');
    marketplaces(Object.fromEntries(repos.map(([, repo], i) => [`mk${i}`, fromGithub(repo).mk])));
    write(join(claudePlugins, 'installed_plugins.json'), {
      version: 2,
      plugins: Object.fromEntries(repos.map((_, i) => [`typesafe@mk${i}`, [{ scope: 'user', installPath: rootOf(i), version: '1.0.0' }]])),
    });
    repos.forEach((_, i) => writeSkill(join(rootOf(i), 'skills', 'folder'), `skill${i}`));
    await refreshSecurityChecks(T0);
    expect([...github, ...skillsSh]).toEqual([]);
    for (const [i, [label]] of repos.entries()) {
      const row = await pluginRow(`typesafe:skill${i}`);
      expect(row.plugin, label).toEqual({ name: 'typesafe', marketplace: `mk${i}`, version: '1.0.0' });
      expect(row.check, label).toEqual(NO_SOURCE);
    }
  });

  it('brings nothing else from the marketplaces file into a response or a request', async () => {
    const secret = 'sk-planted-secret';
    marketplaces({
      mk: {
        source: { source: 'github', repo: 'acme/market', ref: secret, token: secret, url: `https://${secret}@github.com/acme/market` },
        installLocation: `/home/${secret}`,
        lastUpdated: secret,
        [secret]: secret,
      },
      bad: { source: { source: 'github', repo: `https://x:${secret}@github.com/acme/bad` } },
    });
    write(join(claudePlugins, 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'typesafe@mk': [{ scope: 'user', installPath: root, version: '1.0.0' }],
        'typesafe@bad': [{ scope: 'user', installPath: join(claudePlugins, 'cache', 'bad'), version: '1.0.0' }],
      },
    });
    writeSkill(join(claudePlugins, 'cache', 'bad', 'skills', 'x'), 'x');
    await refreshSecurityChecks(T0);
    const extensions = await app.inject({ method: 'GET', url: '/api/extensions' });
    expect(extensions.statusCode).toBe(200);
    expect((await pluginRow()).check!.state).toBe('clear');
    expect((await pluginRow('typesafe:x')).check).toEqual(NO_SOURCE);
    const seen = [JSON.stringify(await skills()), extensions.body, JSON.stringify([github, skillsSh]), logs];
    expect(seen.join('\n') + readFileSync(auditsPath, 'utf8')).not.toContain(secret);
  });

  it('of an agent that records no repository has no source', async () => {
    marketplaces(fromGithub('acme/market'));
    writeSkill(join(work, '.codex', 'plugins', 'cache', 'mk', 'typesafe', '1.0.0', 'skills', 'typesafe-ai'), 'typesafe-ai');
    await refreshSecurityChecks(T0);
    const codex = rowsOf(await skills()).find((s) => s.agent === 'codex' && s.name === LISTED);
    expect(codex?.plugin).toEqual({ name: 'typesafe', marketplace: 'mk', version: '1.0.0' });
    expect(codex?.check).toEqual(NO_SOURCE);
    expect((await pluginRow()).check!.state).toBe('clear');
  });
});

describe('what is sent', () => {
  it('is the repository to GitHub, and the repository and skill name to skills.sh, nothing else', async () => {
    const plant = (what: string) => `planted-${what}`;
    const more = {
      sourceUrl: `https://x-access-token:${plant('token')}@github.com/acme/tools.git?t=${plant('query')}`,
      ref: plant('ref'),
      skillPath: `skills/${plant('path')}/SKILL.md`,
      skillFolderHash: plant('hash'),
      computedHash: plant('computed'),
      pluginName: plant('plugin'),
      installedAt: plant('installed'),
    };
    write(globalLock, {
      ...lockFile({
        'tool one': from('acme/tools', more),
        [plant('renamed')]: from('Acme-2/more.tools_x', { ...more, skillName: 'upstream' }),
        [plant('secret-skill')]: from('acme/planted-private', more),
        [plant('gitlab')]: { ...more, source: 'planted-group/repo', sourceType: 'gitlab' },
      }),
      lastSelectedAgents: [plant('agent')],
    });
    writeSkill(join(sharedSkills, 'tool-one'), plant('frontmatter'), plant('description'));
    for (const name of ['renamed', 'secret-skill', 'gitlab']) writeSkill(join(sharedSkills, plant(name)), plant(name));
    writeSkill(join(claudeSkills, plant('unlocked')), plant('unlocked'));
    writeSkill(join(ALPHA, '.agents', 'skills', 'in-repo'), 'in-repo', plant('description'));
    write(join(ALPHA, 'skills-lock.json'), lockFile({ 'in-repo': from('acme/tools', more) }));
    onRepo = (repo) => ({ body: { private: repo === 'acme/planted-private' } });

    await refreshSecurityChecks(T0);

    expect(github.map((r) => [r.method, r.url, r.body]).sort()).toEqual([
      ['GET', '/repos/Acme-2/more.tools_x', ''],
      ['GET', '/repos/acme/planted-private', ''],
      ['GET', '/repos/acme/tools', ''],
    ]);
    expect(skillsSh.map((r) => [r.method, r.url, r.body]).sort()).toEqual([
      ['GET', `${AUDIT_PATH}Acme-2%2Fmore.tools_x/upstream`, ''],
      ['GET', `${AUDIT_PATH}acme%2Ftools/in-repo`, ''],
      ['GET', `${AUDIT_PATH}acme%2Ftools/tool-one`, ''],
    ]);
    expect(JSON.stringify(skillsSh)).not.toContain('planted');
    expect(JSON.stringify(github.filter((r) => r.url !== '/repos/acme/planted-private'))).not.toContain('planted');
    expect(JSON.stringify(github.map((r) => r.headers))).not.toContain('planted');
    expect(osv).toEqual([]);
  });
});

describe('the repository check', () => {
  it.each<[string, Answer]>([
    ['404', { status: 404, body: { message: 'Not Found' } }],
    ['private: true', { body: { private: true } }],
  ])('(%s) keeps the repository and its skills from skills.sh', async (_label, answer) => {
    installGlobal({ one: from('acme/internal'), two: from('acme/internal'), open: from('acme/tools') });
    onRepo = (repo) => (repo === 'acme/internal' ? answer : PUBLIC);
    await refreshSecurityChecks(T0);
    expect(askedSkills()).toEqual(['acme/tools/open']);
    for (const name of ['one', 'two']) {
      expect(await checkOf(name)).toMatchObject({
        state: 'uncheckable',
        reason: 'private-source',
        source: 'skills.sh',
        skill: { source: 'acme/internal', slug: name },
      });
    }
    expect(await stateOf('open')).toBe('clear');

    forget();
    await refreshSecurityChecks(T0 + 23 * HOUR);
    expect([...github, ...skillsSh]).toEqual([]);
  });

  it.each<[string, Answer]>([
    ['401', { status: 401, body: { private: false } }],
    ['403', { status: 403, body: { private: false } }],
    ['429', { status: 429, body: { private: false } }],
    ['500', { status: 500, body: { private: false } }],
    ['no private field', { body: { full_name: 'acme/tools' } }],
    ['private as a string', { body: { private: 'false' } }],
    ['private as null', { body: { private: null } }],
    ['JSON null', { body: 'null' }],
    ['no JSON', { body: '<html>' }],
  ])('(%s) that says nothing rejects, and skills.sh hears nothing', async (_label, answer) => {
    installGlobal({ tool: from('acme/tools') });
    onRepo = () => answer;
    await expect(refreshSecurityChecks(T0)).rejects.toThrow();
    expect(github).toHaveLength(1);
    expect(skillsSh).toEqual([]);
    expect(await stateOf('tool')).toBe('pending');
    expect(existsSync(auditsPath) ? readFileSync(auditsPath, 'utf8') : '').not.toContain('acme/tools');
  });

  it('is made once a day for a repository, however many skills it has', async () => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools') });
    writeSkill(join(ALPHA, '.agents', 'skills', 'c'), 'c');
    write(join(ALPHA, 'skills-lock.json'), lockFile({ c: from('acme/tools') }));
    await refreshSecurityChecks(T0);
    expect(askedRepos()).toEqual(['acme/tools']);
    expect(askedSkills()).toEqual(['acme/tools/a', 'acme/tools/b', 'acme/tools/c']);

    installGlobal({ a: from('acme/tools'), b: from('acme/tools'), d: from('acme/tools') });
    forget();
    await refreshSecurityChecks(T0 + 23 * HOUR);
    expect(askedRepos()).toEqual([]);
    expect(askedSkills()).toEqual(['acme/tools/d']);

    forget();
    await refreshSecurityChecks(T0 + 24 * HOUR);
    expect(askedRepos()).toEqual(['acme/tools']);
  });

  it('is repeated before a day-old skill is asked about again', async () => {
    installGlobal({ tool: from('acme/tools') });
    await refreshSecurityChecks(T0);
    forget();
    onRepo = () => ({ body: { private: true } });
    await refreshSecurityChecks(T0 + 25 * HOUR);
    expect(askedRepos()).toEqual(['acme/tools']);
    expect(skillsSh).toEqual([]);
    expect(await checkOf('tool')).toMatchObject({ state: 'uncheckable', reason: 'private-source' });
  });

  it('that fails for one repository still lets the others through', async () => {
    installGlobal({ a: from('acme/a'), b: from('acme/b'), c: from('acme/c') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);

    installGlobal({ a: from('acme/a'), b: from('acme/b'), c: from('acme/c'), d: from('acme/d') });
    forget();
    const refused: Record<string, Answer> = { 'acme/a': { status: 401 }, 'acme/d': { status: 500 } };
    onRepo = (repo) => refused[repo] ?? PUBLIC;
    onAudit = () => verdict('pass');
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow(/401/);

    expect(askedRepos()).toEqual(['acme/a', 'acme/b', 'acme/c', 'acme/d']);
    expect(askedSkills()).toEqual(['acme/b/b', 'acme/c/c']);
    expect(await checkOf('a')).toMatchObject({ state: 'flagged', checkedAt: iso(T0) });
    for (const name of ['b', 'c']) {
      expect(await checkOf(name)).toMatchObject({ state: 'clear', checkedAt: iso(T0 + 25 * HOUR) });
    }
    expect(await stateOf('d')).toBe('pending');
  });

  it('that fails later leaves the stored verdict, without asking skills.sh', async () => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);
    const before = readFileSync(auditsPath, 'utf8');
    forget();
    onRepo = () => ({ status: 500 });
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow();
    expect(skillsSh).toEqual([]);
    expect(readFileSync(auditsPath, 'utf8')).toBe(before);
    expect(await checkOf('tool')).toMatchObject({ state: 'flagged', checkedAt: iso(T0) });
  });
});

describe('the verdict', () => {
  it('is "fail" when two providers fail the skill, "warn" when anything else is no pass, and else clear', async () => {
    const verdicts: [string[], string, string | undefined][] = [
      [['fail', 'fail', 'pass'], 'flagged', 'fail'],
      [['fail', 'pass', 'warn', 'fail', 'fail'], 'flagged', 'fail'],
      [['pass', 'pass', 'fail'], 'flagged', 'warn'],
      [['fail'], 'flagged', 'warn'],
      [['fail', 'warn'], 'flagged', 'warn'],
      [['warn', 'warn', 'warn'], 'flagged', 'warn'],
      [['pass', 'warn', 'pass'], 'flagged', 'warn'],
      [['pass', 'pass'], 'clear', undefined],
    ];
    installGlobal(Object.fromEntries(verdicts.map((_, i) => [`tool${i}`, from('acme/tools')])));
    onAudit = (key) => verdict(...verdicts[Number(key.replace('acme/tools/tool', ''))]![0]);
    await refreshSecurityChecks(T0);
    for (const [i, [statuses, state, severity]] of verdicts.entries()) {
      expect(await checkOf(`tool${i}`), statuses.join(' ')).toEqual({
        state,
        source: 'skills.sh',
        skill: { source: 'acme/tools', slug: `tool${i}` },
        url: `https://skills.sh/acme/tools/tool${i}`,
        audits: statuses.map((status, n) => ({ provider: `p${n}`, status })),
        ...(severity ? { severity } : {}),
        checkedAt: iso(T0),
      });
    }
  });

  it.each<[string, [string, string][], string]>([
    ['one provider failing it twice', [['x', 'fail'], ['y', 'pass'], ['x', 'fail']], 'warn'],
    ['two providers, one of them twice', [['x', 'fail'], ['x', 'fail'], ['y', 'fail']], 'fail'],
  ])('counts providers, not audits (%s)', async (_label, list, severity) => {
    installGlobal({ tool: from('acme/tools') });
    const audits = list.map(([provider, status]) => ({ provider, status }));
    onAudit = () => ({ body: { audits } });
    await refreshSecurityChecks(T0);
    expect(await checkOf('tool')).toMatchObject({ state: 'flagged', severity, audits });
  });

  it.each<[string, Answer]>([
    ['a 404', { status: 404 }],
    ['an empty list', { body: { audits: [] } }],
  ])('of a skill nobody audited (%s) is "no-audit", remembered for a day', async (_label, none) => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => none;
    await refreshSecurityChecks(T0);
    expect(await checkOf('tool')).toMatchObject({ state: 'uncheckable', reason: 'no-audit' });
    forget();
    await refreshSecurityChecks(T0 + 23 * HOUR);
    expect(skillsSh).toEqual([]);
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0 + 24 * HOUR);
    expect(await stateOf('tool')).toBe('flagged');
  });

  it('carries only tidy, bounded text', async () => {
    installGlobal({ tool: from('acme/tools') });
    const audit = (more: object) => ({ provider: 'p', status: 'pass', ...more });
    const auditedAt = '2026-05-01T00:00:00.000Z';
    onAudit = () => ({
      body: {
        audits: [
          audit({ provider: 'x'.repeat(100), summary: `  one\n\n two\t${'y'.repeat(500)}`, riskLevel: 'LOW', auditedAt, extra: 'planted' }),
          audit({ riskLevel: 'a'.repeat(16) }),
          audit({ riskLevel: 'a'.repeat(17), summary: ' \n ', auditedAt: 'yesterday-ish' }),
          audit({ riskLevel: 'low risk', summary: 7, auditedAt: 7 }),
          audit({ riskLevel: '<b>' }),
          audit({ riskLevel: '' }),
        ],
      },
    });
    await refreshSecurityChecks(T0);
    expect((await checkOf('tool')).audits).toEqual([
      { provider: 'x'.repeat(40), status: 'pass', riskLevel: 'LOW', summary: `one two ${'y'.repeat(292)}`, auditedAt },
      { provider: 'p', status: 'pass', riskLevel: 'a'.repeat(16) },
      ...Array.from({ length: 4 }, () => ({ provider: 'p', status: 'pass' })),
    ]);
  });

  it.each([
    ['2026-06-01T12:30:00+02:00', '2026-06-01T10:30:00.000Z'],
    [`Mon, 01 Jun 2026 10:30:00 GMT (planted ${'junk '.repeat(500)})`, '2026-06-01T10:30:00.000Z'],
    ['planted-date', undefined],
  ])('dates an audit in ISO form or not at all (%#)', async (auditedAt, expected) => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => ({ body: { audits: [{ provider: 'p', status: 'pass', auditedAt }] } });
    await refreshSecurityChecks(T0);
    expect((await checkOf('tool')).audits).toEqual([
      { provider: 'p', status: 'pass', ...(expected ? { auditedAt: expected } : {}) },
    ]);
    expect(readFileSync(auditsPath, 'utf8')).not.toContain('planted');
  });

  it('is counted in the refresh result', async () => {
    installGlobal({ bad: from('acme/tools'), odd: from('acme/tools'), fine: from('acme/tools'), none: from('acme/tools') });
    onAudit = (key) =>
      ({ 'acme/tools/bad': verdict('fail'), 'acme/tools/odd': verdict('warn'), 'acme/tools/none': { status: 404 } })[key] ??
      verdict('pass');
    expect(await refreshSecurityChecks(T0)).toMatchObject({ packages: 0, skills: 4, skillsFlagged: 2 });
  });
});

describe('an incomplete answer', () => {
  const pass = { provider: 'p', status: 'pass' };
  const audits = (value: unknown): Handler => () => ({ body: { audits: value } });

  it.each<[string, Handler]>([
    ['401', () => ({ ...verdict('pass'), status: 401 })],
    ['429', () => ({ ...verdict('pass'), status: 429 })],
    ['500', () => ({ ...verdict('pass'), status: 500 })],
    ['a dropped connection', (_key, res) => void res.destroy()],
    ['no JSON', () => ({ body: '<html>' })],
    ['JSON null', () => ({ body: 'null' })],
    ['no audits', () => ({ body: {} })],
    ['null audits', audits(null)],
    ['audits as an object', audits({ 0: pass })],
    ['a null audit', audits([pass, null])],
    ['no provider', audits([pass, { status: 'pass' }])],
    ['a blank provider', audits([pass, { provider: '  ', status: 'pass' }])],
    ['a numeric provider', audits([pass, { provider: 7, status: 'pass' }])],
    ['no status', audits([pass, { provider: 'q' }])],
    ['an unknown status', audits([pass, { provider: 'q', status: 'error' }])],
    ['a status in another case', audits([pass, { provider: 'q', status: 'FAIL' }])],
    ['21 audits', audits(Array.from({ length: 21 }, () => pass))],
  ])('(%s) rejects and leaves the stored verdicts alone', async (_label, broken) => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);
    const before = stored().skills;

    onAudit = broken;
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow();
    expect(stored().skills).toEqual(before);
    expect(await checkOf('tool')).toMatchObject({ state: 'flagged', checkedAt: iso(T0) });

    installGlobal({ added: from('acme/tools') });
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow();
    expect(await stateOf('added')).toBe('pending');
  });

  it('is not one of 20 audits', async () => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = audits(Array.from({ length: 20 }, () => pass));
    await refreshSecurityChecks(T0);
    expect((await checkOf('tool')).audits).toHaveLength(20);
  });

  it.each<[string, Answer]>([
    ['401', { status: 401 }],
    ['500', { status: 500 }],
    ['malformed audits', { body: { audits: 'x' } }],
    ['no JSON', { body: '<html>' }],
  ])('(%s) for one skill still lets the others be asked', async (_label, broken) => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools'), c: from('acme/tools') });
    onAudit = () => (skillsSh.length === 1 ? broken : verdict('pass'));
    await expect(refreshSecurityChecks(T0)).rejects.toThrow();
    expect(askedSkills()).toEqual(['acme/tools/a', 'acme/tools/b', 'acme/tools/c']);
    const states = await Promise.all(['a', 'b', 'c'].map(stateOf));
    expect(states.sort()).toEqual(['clear', 'clear', 'pending']);
  });

  it('(malformed) for one repository still lets the others be asked', async () => {
    installGlobal({ a: from('acme/a'), b: from('acme/b') });
    onRepo = () => (github.length === 1 ? { body: {} } : PUBLIC);
    await expect(refreshSecurityChecks(T0)).rejects.toThrow();
    expect(askedRepos()).toEqual(['acme/a', 'acme/b']);
    expect(skillsSh).toHaveLength(1);
  });

  it.each([0, 1, 2])('to request %i of three costs only that skill its new verdict', async (failing) => {
    const names = ['a', 'b', 'c'];
    installGlobal(Object.fromEntries(names.map((n) => [n, from('acme/tools')])));
    await refreshSecurityChecks(T0);

    forget();
    onAudit = () => (skillsSh.length === failing + 1 ? { status: 500 } : verdict('warn'));
    await expect(refreshSecurityChecks(T0 + 25 * HOUR)).rejects.toThrow();
    expect(askedSkills()).toEqual(names.map((n) => `acme/tools/${n}`));
    const failed = auditKey(skillsSh[failing]!);
    for (const name of names) {
      expect(await checkOf(name)).toMatchObject(
        `acme/tools/${name}` === failed
          ? { state: 'clear', checkedAt: iso(T0) }
          : { state: 'flagged', checkedAt: iso(T0 + 25 * HOUR) },
      );
    }

    forget();
    onAudit = () => verdict('pass');
    await refreshSecurityChecks(T0 + 26 * HOUR);
    expect(github).toEqual([]);
    expect(askedSkills()).toEqual([failed]);
  });

  it('is reported as the first of several failures', async () => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools') });
    onAudit = () => ({ status: skillsSh.length === 1 ? 401 : 500 });
    await expect(refreshSecurityChecks(T0)).rejects.toThrow(/401/);
    expect(skillsSh).toHaveLength(2);
  });
});

describe('OSV and skills.sh', () => {
  const states = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/extensions' });
    const server = (res.json() as ExtensionsResponse).agents.flatMap((a) => a.mcpServers ?? []).find((s) => s.name === 's');
    return { server: server?.check?.state, skill: await stateOf('tool') };
  };

  beforeEach(() => {
    installGlobal({ tool: from('acme/tools') });
    configureMcp({ s: { command: 'npx', args: ['-y', 'srv@1.2.3'] } });
  });

  it.each<[string, () => void, object]>([
    ['GitHub', () => (onRepo = (_k, res) => void res.destroy()), { server: 'clear', skill: 'pending' }],
    ['skills.sh', () => (onAudit = () => ({ status: 500 })), { server: 'clear', skill: 'pending' }],
    ['OSV', () => (onOsv = () => ({ status: 500 })), { server: 'pending', skill: 'clear' }],
  ])('do not hold each other back when %s fails, though the refresh rejects', async (_label, breakIt, expected) => {
    breakIt();
    await expect(refreshSecurityChecks(T0)).rejects.toThrow();
    expect(await states()).toEqual(expected);
  });
});

describe('stored verdicts', () => {
  it('are reused for a day and asked again after it', async () => {
    installGlobal({ tool: from('acme/tools') });
    await refreshSecurityChecks(T0);
    forget();
    await refreshSecurityChecks(T0 + DAY - 1);
    expect([...github, ...skillsSh]).toEqual([]);
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0 + DAY);
    expect(askedSkills()).toEqual(['acme/tools/tool']);
    expect(await checkOf('tool')).toMatchObject({ state: 'flagged', checkedAt: iso(T0 + DAY) });
  });

  it.skipIf(process.platform === 'win32')('are kept in an owner-only file', async () => {
    installGlobal({ tool: from('acme/tools') });
    await refreshSecurityChecks(T0);
    expect(statSync(auditsPath).mode & 0o777).toBe(0o600);
  });

  it('survive a while unlisted, unasked, and are dropped at seven days', async () => {
    installGlobal({ tool: from('acme/tools') });
    onAudit = () => verdict('fail');
    await refreshSecurityChecks(T0);
    rmSync(globalLock);
    forget();
    await refreshSecurityChecks(T0 + 7 * DAY - 1);
    expect([...github, ...skillsSh]).toEqual([]);
    installGlobal({ tool: from('acme/tools') });
    expect(await checkOf('tool')).toMatchObject({ state: 'flagged', checkedAt: iso(T0) });

    rmSync(globalLock);
    await refreshSecurityChecks(T0 + 7 * DAY);
    expect(stored()).toMatchObject({ repos: {}, skills: {} });
  });

  const edit = (fn: (store: Stored) => void) => (raw: string): string => {
    const store = JSON.parse(raw) as Stored;
    fn(store);
    return JSON.stringify(store);
  };
  const entry = (s: Stored) => s.skills['acme/tools/tool']!;
  const repo = (s: Stored) => s.repos['acme/tools']!;

  it('are read back from a file rewritten with the same content', async () => {
    installGlobal({ tool: from('acme/tools') });
    await refreshSecurityChecks(T0);
    write(auditsPath, edit(() => {})(readFileSync(auditsPath, 'utf8')));
    bumpMtime(auditsPath);
    expect(await stateOf('tool')).toBe('clear');
  });

  it.each<[string, (raw: string) => string]>([
    ['truncated JSON', (raw) => raw.slice(0, -10)],
    ['JSON null', () => 'null'],
    ['another schema version', edit((s) => (s.schemaVersion = 99))],
    ['an unparsable date', edit((s) => (entry(s).checkedAt = 'yesterday-ish'))],
    ['an invalid status', edit((s) => (entry(s).audits = [{ provider: 'p', status: 'pass' }, { provider: 'q', status: 'ok' }]))],
    ['a null audit', edit((s) => (entry(s).audits = [null]))],
    ['no audits', edit((s) => delete (entry(s) as { audits?: unknown }).audits)],
    ['an unparsable repository date', edit((s) => (repo(s).checkedAt = 'yesterday-ish'))],
    ['a repository verdict that is not a boolean', edit((s) => (repo(s).isPublic = 'true'))],
  ])('(%s) are no answer, never a clean one', async (_label, corrupt) => {
    installGlobal({ tool: from('acme/tools') });
    await refreshSecurityChecks(T0);
    write(auditsPath, corrupt(readFileSync(auditsPath, 'utf8')));
    bumpMtime(auditsPath);
    expect(await stateOf('tool')).toBe('pending');
    await refreshSecurityChecks(T0 + HOUR);
    expect(await stateOf('tool')).toBe('clear');
  });
});

it('a stored empty audit list is never a clean verdict', async () => {
  installGlobal({ tool: from('acme/tools') });
  await refreshSecurityChecks(T0);
  const store = stored();
  store.skills['acme/tools/tool']!.audits = [];
  write(auditsPath, store);
  bumpMtime(auditsPath);
  expect(['pending', 'uncheckable']).toContain(await stateOf('tool'));
});

describe('switching checks off during a refresh', () => {
  let atSwitch = '';
  const off = (answer: Answer): Answer => {
    atSwitch = readFileSync(auditsPath, 'utf8');
    turn(false);
    return answer;
  };

  it.each<[string, () => void, number, number]>([
    ['the repository check', () => (onRepo = () => off(PUBLIC)), 1, 0],
    ['a failing repository check', () => (onRepo = () => off({ status: 500 })), 1, 0],
    ['the first of two audits', () => (onAudit = () => off(verdict('fail'))), 1, 1],
    ['a failing audit', () => (onAudit = () => off({ status: 500 })), 1, 1],
    ['the last audit', () => (onAudit = () => (skillsSh.length === 2 ? off(verdict('fail')) : verdict('fail'))), 1, 2],
  ])('at %s sends no more and stores nothing further', async (_label, arrange, repos, audits) => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools') });
    await refreshSecurityChecks(T0);
    forget();
    arrange();
    expect(await refreshSecurityChecks(T0 + 25 * HOUR)).toBeNull();
    expect([github.length, skillsSh.length]).toEqual([repos, audits]);
    expect(readFileSync(auditsPath, 'utf8')).toBe(atSwitch);
  });
});

describe('an untrusted lock file', () => {
  it.each([
    ['dots inside a name', `a${'.'.repeat(500_000)}a`],
    ['a run of dots and hyphens', '.-'.repeat(512 * 1024)],
    ['a run inside a name', `a${'-.'.repeat(512 * 1024)}a`],
  ])('cannot stall the folder name (%s)', (_label, name) => {
    const start = performance.now();
    expect(skillFolderName(name)).toBe('');
    expect(performance.now() - start).toBeLessThan(500);
  });

  it.each([
    ['..a-b..', 'a-b'],
    ['-.-a.b_c-.-', 'a.b_c'],
    ['---', ''],
    ['.', ''],
    ['', ''],
  ])('still names %j %j', (name, folder) => {
    expect(skillFolderName(name)).toBe(folder);
  });

  // Runs collapse to one hyphen, so a long key can still name a short folder.
  const padded = (length: number) => `x${'!'.repeat(length - 2)}y`;

  it.each<[string, (length: number) => LockEntries, string]>([
    ['key', (n) => ({ [padded(n)]: from('acme/tools') }), 'x-y'],
    ['skillName', (n) => ({ 'x-y': from('acme/tools', { skillName: padded(n) }) }), 'x-y'],
  ])('has a %s of up to 255 characters read and a longer one ignored', async (_label, entries, slug) => {
    writeSkill(join(sharedSkills, 'x-y'), 'tool');
    write(globalLock, lockFile(entries(256)));
    await refreshSecurityChecks(T0);
    expect(await checkOf('tool')).toEqual({ state: 'uncheckable', reason: 'no-source' });
    expect(github).toEqual([]);

    write(globalLock, lockFile(entries(255)));
    await refreshSecurityChecks(T0);
    expect(await checkOf('tool')).toMatchObject({ state: 'clear', skill: { slug } });
  });

  it('has its first 2,000 entries read', async () => {
    const names = Array.from({ length: 2001 }, (_, i) => `n${i + 1}`);
    for (const name of ['n2000', 'n2001']) writeSkill(join(ALPHA, '.agents', 'skills', name), name);
    write(join(ALPHA, 'skills-lock.json'), lockFile(Object.fromEntries(names.map((n) => [n, from('acme/tools')]))));
    await refreshSecurityChecks(T0);
    expect(askedSkills()).toEqual(['acme/tools/n2000']);
    expect(await stateOf('n2000')).toBe('clear');
    expect(await checkOf('n2001')).toEqual({ state: 'uncheckable', reason: 'no-source' });
  });

  it('causes no request for skills no agent lists', async () => {
    const many = (prefix: string) =>
      Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`${prefix}${i}`, from(`acme/${prefix}${i}`)]));
    write(globalLock, lockFile({ hollow: from('acme/hollow'), ...many('g') }));
    write(join(ALPHA, 'skills-lock.json'), lockFile({ hollow: from('acme/hollow'), ...many('p') }));
    for (const root of [sharedSkills, join(ALPHA, '.agents', 'skills')]) write(join(root, 'hollow', 'README.md'), 'no skill');
    await refreshSecurityChecks(T0);
    expect([...github, ...skillsSh]).toEqual([]);
  });
});

describe('a host that refuses or cannot be reached', () => {
  const drop: Handler = (_key, res) => void res.destroy();
  const hang: Handler = () => new Promise<void>(() => {});
  const refusals: [string, Handler][] = [
    ['403', () => ({ status: 403 })],
    ['429', () => ({ status: 429 })],
    ['a dropped connection', drop],
    ['a timeout', hang],
  ];

  async function rejectsQuickly(now: number): Promise<void> {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(200));
    try {
      await expect(refreshSecurityChecks(now)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  }

  it.each(refusals)('(GitHub, %s) is left alone, while known repositories are still served', async (_label, refuse) => {
    installGlobal({ old: from('acme/known') });
    await refreshSecurityChecks(T0);
    installGlobal({ n1: from('acme/n1'), old: from('acme/known'), n2: from('acme/n2'), more: from('acme/known') });
    forget();
    onRepo = refuse;
    await rejectsQuickly(T0 + HOUR);
    expect(github).toHaveLength(1);
    expect(askedSkills()).toEqual(['acme/known/more']);
    expect(await stateOf('more')).toBe('clear');
    expect(await stateOf('n1')).toBe('pending');
    expect(await stateOf('n2')).toBe('pending');
  });

  it.each(refusals)('(skills.sh, %s) is left alone, keeping what it already said', async (_label, refuse) => {
    const names = ['a', 'b', 'c'];
    installGlobal(Object.fromEntries(names.map((n) => [n, from('acme/tools')])));
    onAudit = (key, res) => (skillsSh.length === 1 ? verdict('warn') : refuse(key, res));
    await rejectsQuickly(T0);
    expect(skillsSh).toHaveLength(2);
    const answered = auditKey(skillsSh[0]!);
    for (const name of names) expect(await stateOf(name)).toBe(answered === `acme/tools/${name}` ? 'flagged' : 'pending');
  });
});

describe('a slow skills.sh', () => {
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };

  it('has its first answers saved while later ones are in flight, and kept when those fail', async () => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools') });
    const { gate, release } = gated();
    onAudit = async () => {
      if (skillsSh.length === 1) return verdict('fail');
      await gate;
      return { status: 500 };
    };
    const run = expect(refreshSecurityChecks(T0)).rejects.toThrow();
    await until(() => skillsSh.length === 2);
    const first = auditKey(skillsSh[0]!);
    try {
      expect(Object.keys(stored().skills)).toEqual([first]);
    } finally {
      release();
      await run;
    }
    expect(Object.keys(stored().skills)).toEqual([first]);
    expect(await stateOf(first.split('/').at(-1)!)).toBe('flagged');
  });

  it('does not hold back the OSV query for a new MCP server', async () => {
    installGlobal({ a: from('acme/tools') });
    const { gate, release } = gated();
    onAudit = async () => (await gate, verdict('pass'));
    const first = refreshSecurityChecks(T0);
    await until(() => skillsSh.length === 1);
    configureMcp({ s: { command: 'npx', args: ['srv@1.2.3'] } });
    const second = refreshSecurityChecks(T0);
    try {
      await until(() => existsSync(osvPath));
      expect(osv).toHaveLength(1);
      expect(existsSync(auditsPath) ? stored().skills : {}).toEqual({});
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect([github.length, skillsSh.length]).toEqual([1, 1]);
    expect(await stateOf('a')).toBe('clear');
  });

  it('is asked once per skill by concurrent refreshes, as is OSV per package', async () => {
    installGlobal({ a: from('acme/tools'), b: from('acme/tools') });
    configureMcp({ s: { command: 'npx', args: ['srv@1.2.3'] } });
    const slowly = (answer: Handler): Handler => async (key, res) => (await sleep(50), answer(key, res));
    onAudit = slowly(onAudit);
    onOsv = slowly(onOsv);
    await Promise.all([refreshSecurityChecks(T0), refreshSecurityChecks(T0), refreshSecurityChecks(T0)]);
    expect([osv.length, github.length]).toEqual([1, 1]);
    expect(askedSkills()).toEqual(['acme/tools/a', 'acme/tools/b']);
  });
});

describe('opening the skills page', () => {
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('starts a refresh for a pending skill without waiting for a slow answer', async () => {
    installGlobal({ tool: from('acme/tools') });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    onAudit = async () => (await gate, verdict('fail'));
    later(61_000);
    expect(await stateOf('tool')).toBe('pending');
    await until(() => skillsSh.length > 0);
    expect(await stateOf('tool')).toBe('pending');
    release();
    await until(() => existsSync(auditsPath));
    expect(await stateOf('tool')).toBe('flagged');
    expect(skillsSh).toHaveLength(1);
  });

  it('retries unreachable services once a minute, sharing that with the extensions page', async () => {
    installGlobal({ tool: from('acme/tools') });
    configureMcp({ s: { command: 'npx', args: ['srv@1.2.3'] } });
    onRepo = (_key, res) => void res.destroy();
    onOsv = (_key, res) => void res.destroy();
    const poll = async () => {
      for (let i = 0; i < 3; i++) {
        expect((await app.inject({ method: 'GET', url: '/api/extensions' })).statusCode).toBe(200);
        expect(await stateOf('tool')).toBe('pending');
        await sleep(30);
      }
    };
    later(61_000);
    await poll();
    later(58_000);
    await poll();
    expect([github.length, osv.length]).toEqual([1, 1]);
    later(3_000);
    await poll();
    expect([github.length, osv.length]).toEqual([2, 2]);
  });

  it('sends nothing when no skill is pending', async () => {
    installGlobal({ tool: from('acme/tools'), odd: { source: 'acme/tools', sourceType: 'gitlab' } });
    writeSkill(join(claudeSkills, 'unlocked'), 'unlocked');
    await refreshSecurityChecks(T0);
    forget();
    later(61_000);
    await skills();
    await sleep(50);
    expect([...github, ...skillsSh]).toEqual([]);
  });
});

describe('logging', () => {
  it.each<[string, () => void]>([
    ['GitHub failing', () => (onRepo = () => ({ status: 500 }))],
    ['skills.sh failing', () => (onAudit = () => ({ body: { audits: 'planted-answer' } }))],
  ])('names no skill or repository with %s', async (_label, breakIt) => {
    const printed: unknown[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args) => void printed.push(...args.map(String))),
    );
    try {
      installGlobal({ 'planted-skill': from('planted-owner/planted-repo') });
      breakIt();
      delete process.env.CLAUDESCOPE_SECURITY_CHECKS;
      const put = await app.inject({ method: 'PUT', url: '/api/settings', payload: { set: { securityChecks: true } } });
      expect(put.statusCode).toBe(200);
      await until(() => logs.includes('security check refresh failed'));
      vi.setSystemTime(Date.now() + 61_000);
      expect(await stateOf('planted-skill')).toBe('pending');
      await expect(refreshSecurityChecks()).rejects.toThrow();
      expect(logs + JSON.stringify(printed)).not.toContain('planted');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
