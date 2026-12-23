import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  AgentExtensions,
  AgentSkills,
  AgentSubagents,
  ExtensionsResponse,
  InstalledSkill,
  ProjectSkills,
  SkillsResponse,
  SubagentsResponse,
} from '@claudescope/shared';
import { jsonl } from './helpers.js';
import { mirrorRoot, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-project-ext-');
const work = realpathSync(box.work);
const HOME_ENV = ['HOME', 'USERPROFILE'];
const savedHome = HOME_ENV.map((k) => [k, process.env[k]] as const);
for (const k of HOME_ENV) process.env[k] = work;

const { antigravityHome } = await import('../src/settings.js');
const { connectors } = await import('../src/connectors/registry.js');
const { localProjects } = await import('../src/data/projects/local.js');
const { projectIdFromCwd } = await import('../src/data/projects/id.js');
const { reindex } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const M1 = randomUUID();
const claudeHome = dirname(box.localRoots['claude-code']);
const sharedSkills = join(dirname(claudeHome), '.agents', 'skills');
const ALPHA = join(work, 'src', 'alpha');
const BETA = join(work, 'src', 'beta');
const BARE = join(work, 'src', 'bare');
const GONE = join(work, 'src', 'gone');
const REMOTE_ONLY = join(work, 'src', 'remote-only');
const FILE_CWD = join(work, 'src', 'a-file');
const RELATIVE_CWD = 'packages';

const ref = (cwd: string) => ({
  id: projectIdFromCwd(cwd),
  cwd: cwd.replace(work, '~'),
  displayName: basename(cwd),
});

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

function writeSkill(dir: string, name?: string): void {
  write(join(dir, 'SKILL.md'), name ? `---\nname: ${name}\n---\n` : '# No frontmatter\n');
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, 'dir');
}

const stamp = (minute: number, s: number): string =>
  `2026-06-01T10:${String(minute).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`;

function writeSession(root: string, id: string, cwd: string, minute: number, skills: string[] = []): void {
  const base = { sessionId: id, cwd, isSidechain: false };
  write(
    join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`),
    jsonl([
      { ...base, type: 'user', uuid: `${id}-u`, parentUuid: null, timestamp: stamp(minute, 0), message: { role: 'user', content: `start ${id}` } },
      ...['', ...skills].map((skill, i) => ({
        ...base,
        type: 'assistant',
        uuid: `${id}-a${i}`,
        parentUuid: `${id}-u`,
        timestamp: stamp(minute, i + 1),
        message: {
          id: `msg-${id}-${i}`,
          role: 'assistant',
          model: 'claude-opus-4-8',
          content: [skill ? { type: 'tool_use', id: `${id}-t${i}`, name: 'Skill', input: { skill } } : { type: 'text', text: 'ok' }],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      })),
    ]),
  );
}

function writeAgentMd(path: string, name: string): void {
  write(path, `---\nname: ${name}\ndescription: d\n---\n`);
}

const claudeSettings = (command: string, plugin: string) => ({
  hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] },
  enabledPlugins: { [plugin]: true },
});

function writeSpawns(root: string, id: string, cwd: string, minute: number, agents: string[]): void {
  const base = { sessionId: id, cwd, isSidechain: false };
  write(
    join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`),
    jsonl([
      { ...base, type: 'user', uuid: `${id}-u`, parentUuid: null, timestamp: stamp(minute, 0), message: { role: 'user', content: `start ${id}` } },
      ...agents.map((agent, i) => ({
        ...base,
        type: 'assistant',
        uuid: `${id}-a${i}`,
        parentUuid: `${id}-u`,
        timestamp: stamp(minute, i + 1),
        message: {
          id: `msg-${id}-${i}`,
          role: 'assistant',
          model: 'claude-opus-4-8',
          content: [{ type: 'tool_use', id: `${id}-t${i}`, name: 'Agent', input: { description: 'd', prompt: 'go', subagent_type: agent } }],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      })),
    ]),
  );
}

function writeKindFixtures(): void {
  writeAgentMd(join(claudeHome, 'agents', 'home-agent.md'), 'home-agent');
  writeAgentMd(join(ALPHA, '.claude', 'agents', 'reviewer.md'), 'reviewer');
  writeAgentMd(join(ALPHA, 'packages', 'inner', '.claude', 'agents', 'nested-agent.md'), 'nested-agent');
  writeAgentMd(join(ALPHA, '.github', 'agents', 'gh-agent.agent.md'), 'gh-agent');
  write(join(ALPHA, 'opencode.json'), { agent: { ocOne: { description: 'd' }, ocTwo: { description: 'd' } } });
  write(join(process.env.OPENCODE_CONFIG_DIR!, 'opencode.json'), {
    agent: { homeOne: { description: 'd' }, homeTwo: { description: 'd' } },
  });
  write(join(ALPHA, '.claude', 'settings.json'), claudeSettings('./alpha-shared.sh', 'alpha-plugin@mk'));
  write(join(ALPHA, '.claude', 'settings.local.json'), claudeSettings('./alpha-local.sh', 'local-plugin@mk'));

  writeAgentMd(join(BETA, '.claude', 'agents', 'reviewer.md'), 'reviewer');
  writeAgentMd(join(BETA, '.claude', 'agents', 'only-beta-agent.md'), 'only-beta-agent');
  write(join(BETA, '.claude', 'settings.json'), claudeSettings('./beta.sh', 'beta-plugin@mk'));

  writeAgentMd(join(REMOTE_ONLY, '.claude', 'agents', 'far-agent.md'), 'far-agent');
  write(join(REMOTE_ONLY, '.claude', 'settings.json'), claudeSettings('./far-hook.sh', 'far-plugin@mk'));

  const local = box.localRoots['claude-code'];
  writeSpawns(local, 'as1', ALPHA, 10, ['reviewer', 'reviewer', 'only-beta-agent', 'home-agent', 'Explore']);
  writeSpawns(local, 'bs1', BETA, 11, ['reviewer', 'only-beta-agent', 'home-agent', 'Explore']);
}

function writeFixtures(): void {
  for (const root of Object.values(box.localRoots)) mkdirSync(root, { recursive: true });
  mkdirSync(process.env.OPENCODE_DATA_DIR!, { recursive: true });

  writeSkill(join(claudeHome, 'skills', 'homely'), 'homely');
  writeSkill(join(claudeHome, 'skills', 'stored'));

  writeSkill(join(ALPHA, '.claude', 'skills', 'deploy'), 'deploy');
  writeSkill(join(ALPHA, '.agents', 'skills', 'both'), 'both');
  link(join(ALPHA, '.agents', 'skills', 'both'), join(ALPHA, '.claude', 'skills', 'both'));
  link(join(claudeHome, 'skills', 'homely'), join(ALPHA, '.claude', 'skills', 'homely'));
  link(join(claudeHome, 'skills', 'stored'), join(ALPHA, '.claude', 'skills', 'renamed'));
  writeSkill(join(sharedSkills, 'common'), 'common');
  link(join(sharedSkills, 'common'), join(ALPHA, '.claude', 'skills', 'common'));
  link(join(work, 'nowhere'), join(ALPHA, '.claude', 'skills', 'dangling'));
  writeSkill(join(ALPHA, 'packages', 'inner', '.claude', 'skills', 'nested'), 'nested');
  writeSkill(join(work, 'src', '.claude', 'skills', 'parental'), 'parental');
  write(join(ALPHA, '.mcp.json'), { mcpServers: { alphaSrv: { command: 'npx' } } });
  write(join(work, 'src', '.mcp.json'), { mcpServers: { parentSrv: { command: 'npx' } } });

  writeSkill(join(BETA, '.claude', 'skills', 'deploy'), 'deploy');
  writeSkill(join(BETA, '.claude', 'skills', 'only-beta'), 'only-beta');
  const newest = new Date('2100-01-01T00:00:00.000Z');
  utimesSync(join(BETA, '.claude', 'skills', 'only-beta', 'SKILL.md'), newest, newest);
  write(join(BETA, '.mcp.json'), '{ "mcpServers": { "broken": ');
  mkdirSync(join(BETA, '.github', 'mcp.json'), { recursive: true });
  write(join(BETA, '.codex', 'config.toml'), '[mcp_servers.betaSrv]\ncommand = "npx"\n');

  mkdirSync(BARE, { recursive: true });
  write(FILE_CWD, 'not a directory');

  writeSkill(join(REMOTE_ONLY, '.claude', 'skills', 'far'), 'far');
  write(join(REMOTE_ONLY, '.mcp.json'), { mcpServers: { farSrv: { command: 'npx' } } });

  const scoped = (name: string) => ({ mcpServers: { [name]: { command: 'npx' } } });
  write(join(claudeHome, '.claude.json'), {
    projects: {
      [ALPHA]: scoped('direct'),
      [join(ALPHA, '.claude', 'worktrees', 'feat')]: scoped('from-worktree'),
      [REMOTE_ONLY]: scoped('remote-path'),
      [join(work, 'src', 'never-indexed')]: scoped('unknown-path'),
    },
  });

  const local = box.localRoots['claude-code'];
  writeSession(local, 'a1', ALPHA, 1, ['deploy', 'deploy', 'homely', 'only-beta', 'ghost', 'renamed']);
  writeSession(local, 'a2', join(ALPHA, '.claude', 'worktrees', 'feat'), 2, ['deploy']);
  writeSession(local, 'b1', BETA, 3, ['deploy', 'only-beta', 'homely', 'ghost']);
  writeSession(local, 'g1', GONE, 4, ['deploy']);
  writeSession(local, 'bare1', BARE, 5);
  writeSession(local, 'f1', FILE_CWD, 6);
  writeSession(local, 'r1', RELATIVE_CWD, 7);
  writeSession(local, 'h1', work, 9);

  writeKindFixtures();

  writeMirrorMachine(box.mirrorDir, M1, { id: M1, name: 'laptop' });
  writeSession(mirrorRoot(box.mirrorDir, M1, 'claude-code'), 'far1', REMOTE_ONLY, 8);
}

let app: FastifyInstance;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  for (const [k, v] of savedHome) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(box.work, { recursive: true, force: true });
});

async function get<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode).toBe(200);
  return res.json() as T;
}

async function skillsOf(id: string): Promise<AgentSkills> {
  const agent = (await get<SkillsResponse>('/api/skills')).agents.find((a) => a.connectorId === id);
  if (!agent) throw new Error(`${id} missing from /api/skills`);
  return agent;
}

async function extensionsOf(id: string): Promise<AgentExtensions> {
  const agent = (await get<ExtensionsResponse>('/api/extensions')).agents.find((a) => a.connectorId === id);
  if (!agent) throw new Error(`${id} missing from /api/extensions`);
  return agent;
}

async function subagentsOf(id: string): Promise<AgentSubagents> {
  const agent = (await get<SubagentsResponse>('/api/subagents')).agents.find((a) => a.connectorId === id);
  if (!agent) throw new Error(`${id} missing from /api/subagents`);
  return agent;
}

const inProject = (a: AgentSkills, cwd: string): ProjectSkills | undefined =>
  a.projects.find((p) => p.project.id === projectIdFromCwd(cwd));

function skillIn(a: AgentSkills, cwd: string, name: string): InstalledSkill {
  const skill = inProject(a, cwd)?.skills.find((s) => s.name === name);
  if (!skill) throw new Error(`${name} missing from ${cwd}`);
  return skill;
}

const unlocated = (a: AgentSkills, name: string) => a.unlocated.find((u) => u.name === name)?.usage;

describe('which projects are scanned', () => {
  it('is the existing absolute directories of local sessions, worktrees folded', async () => {
    expect((await localProjects()).map((p) => p.cwd).sort()).toEqual([work, ALPHA, BARE, BETA].sort());
  });

  it('never reads a project only a remote machine points to, though it exists here', async () => {
    const sessions = await get<{ id: string }[]>('/api/sessions?limit=500');
    expect(sessions.map((s) => s.id)).toContain('far1');
    const bodies = JSON.stringify([await get('/api/skills'), await get('/api/extensions')]);
    expect(bodies).not.toContain('farSrv');
    expect(bodies).not.toContain('"far"');
  });

  it('reads the project root only, neither parents nor subdirectories', async () => {
    const bodies = JSON.stringify([await get('/api/skills'), await get('/api/extensions')]);
    for (const name of ['nested', 'parental', 'parentSrv']) expect(bodies).not.toContain(`"${name}"`);
  });
});

describe('GET /api/skills — projects', () => {
  it('groups them by project, home-contracted, without projects that have none', async () => {
    const claude = await skillsOf('claude-code');
    expect(claude.projects.map((p) => p.project)).toEqual([ref(ALPHA), ref(BETA)]);
    expect(skillIn(claude, ALPHA, 'deploy')).toMatchObject({
      origin: 'project',
      sourcePath: join('~', 'src', 'alpha', '.claude', 'skills', 'deploy'),
    });
    expect((await skillsOf('codex')).projects.map((p) => p.project)).toEqual([ref(ALPHA)]);
  });

  it('counts a name shared by two projects separately', async () => {
    const claude = await skillsOf('claude-code');
    expect(skillIn(claude, ALPHA, 'deploy').usage).toMatchObject({ calls: 3, sessions: 2 });
    expect(skillIn(claude, BETA, 'deploy').usage).toMatchObject({ calls: 1, sessions: 1 });
    expect(skillIn(await skillsOf('copilot'), ALPHA, 'deploy').usage).toBeUndefined();
  });

  it('keeps counting a home skill over every session', async () => {
    const homely = (await skillsOf('claude-code')).skills.find((s) => s.name === 'homely')!;
    expect(homely.usage).toMatchObject({ calls: 2, sessions: 2 });
  });

  it('does not repeat a home skill that a project dir links to', async () => {
    const names = inProject(await skillsOf('claude-code'), ALPHA)!.skills.map((s) => s.name);
    expect(names).toEqual(['both', 'common', 'deploy']);
  });

  it('shows one real dir under each agent that reads it, naming the others', async () => {
    const claude = skillIn(await skillsOf('claude-code'), ALPHA, 'both');
    const codex = skillIn(await skillsOf('codex'), ALPHA, 'both');
    expect(claude.visibleTo).toContain('codex');
    expect(claude.visibleTo).not.toContain('claude-code');
    expect(codex.visibleTo).toContain('claude-code');
    const opencode = inProject(await skillsOf('opencode'), ALPHA)!.skills.filter((s) => s.name === 'both');
    expect(opencode).toHaveLength(1);
  });

  it('names on a home skill only the agents that have it in their own home', async () => {
    const homely = (await skillsOf('claude-code')).skills.find((s) => s.name === 'homely')!;
    expect(skillIn(await skillsOf('copilot'), ALPHA, 'homely')).toBeDefined();
    expect(homely.visibleTo).toEqual(['opencode']);
  });

  it('adds no agent to a home skill when the home dir is itself a project', async () => {
    const saved = process.env.CLAUDE_PROJECTS_DIR;
    process.env.CLAUDE_PROJECTS_DIR = join(work, '.claude', 'projects');
    try {
      mkdirSync(process.env.CLAUDE_PROJECTS_DIR, { recursive: true });
      writeSkill(join(work, '.claude', 'skills', 'solo'), 'solo');
      const claude = await skillsOf('claude-code');
      expect(skillIn(await skillsOf('copilot'), work, 'solo')).toBeDefined();
      expect(claude.skills.find((s) => s.name === 'solo')!.visibleTo).toEqual(['opencode']);
      expect(inProject(claude, work)).toBeUndefined();
    } finally {
      process.env.CLAUDE_PROJECTS_DIR = saved;
      rmSync(join(work, '.claude'), { recursive: true, force: true });
    }
  });

  it('locates a used name per project, merging what stays unexplained', async () => {
    const claude = await skillsOf('claude-code');
    expect(unlocated(claude, 'only-beta')).toMatchObject({ calls: 1, sessions: 1, lastUsedAt: stamp(1, 5) });
    expect(unlocated(claude, 'deploy')).toMatchObject({ calls: 1, sessions: 1, lastUsedAt: stamp(4, 2) });
    expect(unlocated(claude, 'ghost')).toEqual({ calls: 2, sessions: 2, lastUsedAt: stamp(3, 5) });
    expect(unlocated(claude, 'homely')).toBeUndefined();
  });

  it('locates a name kept in the project as a differently named link to a home skill', async () => {
    expect(unlocated(await skillsOf('claude-code'), 'renamed')).toBeUndefined();
  });
});

describe('the skills overview', () => {
  it('counts and previews project skills together with home skills', async () => {
    const { connectors: cards } = await get<SkillsResponse>('/api/skills');
    expect(cards.find((c) => c.connectorId === 'claude-code')).toMatchObject({
      installed: 7,
      used: 4,
      neverUsed: 3,
      preview: { name: 'only-beta' },
    });
  });
});

describe('an agent that is not installed', () => {
  const copilotRoot = box.localRoots.copilot;
  const opencodeRoot = process.env.OPENCODE_DATA_DIR!;
  const absent = ['copilot', 'opencode', 'grok', 'junie', 'antigravity'];
  const roots = [copilotRoot, opencodeRoot, box.localRoots.grok, box.localRoots.junie, box.localRoots.antigravity];
  const copilotMcp = join(dirname(copilotRoot), 'mcp-config.json');

  beforeEach(() => {
    for (const root of roots) rmSync(root, { recursive: true });
  });

  afterEach(() => {
    rmSync(copilotMcp, { force: true });
    for (const root of roots) mkdirSync(root, { recursive: true });
  });

  it('does not appear because a repository or the shared home skills hold something it would read', async () => {
    const skills = await get<SkillsResponse>('/api/skills');
    const extensions = await get<ExtensionsResponse>('/api/extensions');
    const ids = [...skills.connectors, ...skills.agents, ...extensions.agents].map((a) => a.connectorId);
    expect(ids).toContain('claude-code');
    expect(ids.filter((id) => absent.includes(id))).toEqual([]);
  });

  it('is not named in visibleTo of a repo-local skill', async () => {
    const { visibleTo } = skillIn(await skillsOf('claude-code'), ALPHA, 'both');
    expect(visibleTo).toContain('codex');
    expect(visibleTo).not.toContain('copilot');
    expect(visibleTo).not.toContain('opencode');
  });

  it('is not named in visibleTo of a project link to the shared home skills', async () => {
    const { visibleTo } = skillIn(await skillsOf('claude-code'), ALPHA, 'common');
    expect(visibleTo).toContain('codex');
    expect(visibleTo.filter((id) => absent.includes(id))).toEqual([]);
  });

  it('counts as installed on home config alone, without its sessions dir', async () => {
    write(copilotMcp, { mcpServers: { homeSrv: { command: 'npx' } } });
    expect((await extensionsOf('copilot')).mcpServers!.map((s) => s.name)).toEqual(['homeSrv', 'alphaSrv']);
  });
});

describe('GET /api/extensions — project MCP servers', () => {
  it('lists in-repo servers with their project', async () => {
    const servers = (await extensionsOf('claude-code')).mcpServers!;
    expect(servers.find((s) => s.name === 'alphaSrv')).toMatchObject({
      scope: 'project',
      project: join('~', 'src', 'alpha'),
      projectRef: ref(ALPHA),
      sourcePath: join('~', 'src', 'alpha', '.mcp.json'),
    });
  });

  it('refs a ~/.claude.json project entry only when its folded path is a known local project', async () => {
    const servers = (await extensionsOf('claude-code')).mcpServers!;
    const refOf = (name: string) => {
      const server = servers.find((s) => s.name === name);
      expect(server?.scope, name).toBe('project');
      return server!.projectRef;
    };
    expect(refOf('direct')).toEqual(ref(ALPHA));
    expect(refOf('from-worktree')).toEqual(ref(ALPHA));
    expect(refOf('remote-path')).toBeUndefined();
    expect(refOf('unknown-path')).toBeUndefined();
  });

  it('skips broken in-repo files without losing the same project for other agents', async () => {
    expect((await extensionsOf('codex')).mcpServers!.map((s) => s.name)).toEqual(['betaSrv']);
    expect((await extensionsOf('copilot')).mcpServers!.map((s) => s.name)).toEqual(['alphaSrv']);
  });

  it.each([
    ['codex', 'CODEX_SESSIONS_DIR', '.codex', 'config.toml', [['betaSrv', 'beta/.codex/config.toml']]],
    ['grok', 'GROK_SESSIONS_DIR', '.grok', 'config.toml', [['alphaSrv', 'alpha/.mcp.json']]],
    ['junie', 'JUNIE_SESSIONS_DIR', '.junie', 'mcp/mcp.json', []],
  ])('lists the %s home config once when the home dir is itself a project', async (id, env, dir, file, inRepo) => {
    const saved = process.env[env];
    const config = join(work, dir, file);
    process.env[env] = join(work, dir, 'sessions');
    try {
      write(config, file.endsWith('.toml') ? '[mcp_servers.betaSrv]\ncommand = "npx"\n' : { mcpServers: { betaSrv: { command: 'npx' } } });
      const rows = (await extensionsOf(id)).mcpServers!.map((s) => [s.name, s.scope, s.sourcePath]);
      expect(rows).toEqual([
        ['betaSrv', 'user', join('~', dir, file)],
        ...inRepo.map(([name, path]) => [name, 'project', join('~', 'src', path!)]),
      ]);
    } finally {
      process.env[env] = saved;
      rmSync(join(work, dir), { recursive: true, force: true });
    }
  });

  it('is empty for an agent with readers and no servers, and null for a kind it has no reader for', async () => {
    const pi = await extensionsOf('pi');
    expect(pi.mcpServers).toEqual([]);
    expect(pi.hooks).toBeNull();
  });
});

describe('a throwing project reader', () => {
  const throwFor = (hook: 'projectSkills' | 'projectMcpServers', cwd: string) => {
    const target = connectors.find((c) => c.id === 'claude-code')!;
    const real = target[hook]!.bind(target) as (dir: string) => never[];
    vi.spyOn(target, hook).mockImplementation((dir: string) => {
      if (dir === cwd) throw new Error('boom');
      return real(dir);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  };

  it('costs only that agent its skills in that project', async () => {
    const before = await skillsOf('codex');
    throwFor('projectSkills', ALPHA);
    const claude = await skillsOf('claude-code');
    expect(claude.projects.map((p) => p.project.displayName)).toEqual(['beta']);
    expect(claude.skills.map((s) => s.name)).toContain('homely');
    expect(inProject(await skillsOf('codex'), ALPHA)!.skills.map((s) => s.name)).toEqual(
      inProject(before, ALPHA)!.skills.map((s) => s.name),
    );
  });

  it('costs only that agent its in-repo MCP servers in that project', async () => {
    const copilot = await extensionsOf('copilot');
    throwFor('projectMcpServers', ALPHA);
    const names = (await extensionsOf('claude-code')).mcpServers!.map((s) => s.name);
    expect(names).not.toContain('alphaSrv');
    expect(names).toContain('direct');
    expect(await extensionsOf('copilot')).toEqual(copilot);
  });
});

describe('GET /api/subagents — projects', () => {
  const usage = (a: AgentSubagents, cwd: string, name: string) =>
    a.projects.find((p) => p.project.id === projectIdFromCwd(cwd))!.subagents.find((s) => s.name === name)!.usage;

  it('counts a definition over its own project and a home one over all', async () => {
    const claude = await subagentsOf('claude-code');
    expect(claude.projects.map((p) => [p.project, p.subagents.map((s) => s.name)])).toEqual([
      [ref(ALPHA), ['reviewer']],
      [ref(BETA), ['only-beta-agent', 'reviewer']],
    ]);
    expect(claude.projects[0]!.subagents[0]!.sourcePath).toBe(join('~', 'src', 'alpha', '.claude', 'agents', 'reviewer.md'));
    expect(usage(claude, ALPHA, 'reviewer')).toEqual({ calls: 2, sessions: 1, lastUsedAt: stamp(10, 2) });
    expect(usage(claude, BETA, 'reviewer')).toMatchObject({ calls: 1, sessions: 1 });
    expect(usage(claude, BETA, 'only-beta-agent')).toMatchObject({ calls: 1, sessions: 1 });
    expect(claude.subagents.map((s) => [s.name, s.usage?.calls])).toEqual([['home-agent', 2]]);
  });

  it('keeps a name undefined where its own repository does not define it, and the card adds up', async () => {
    const { agents, connectors: cards } = await get<SubagentsResponse>('/api/subagents');
    const claude = agents.find((a) => a.connectorId === 'claude-code')!;
    expect(claude.unlocated).toEqual([
      { name: 'Explore', usage: { calls: 2, sessions: 2, lastUsedAt: stamp(11, 4) } },
      { name: 'only-beta-agent', usage: { calls: 1, sessions: 1, lastUsedAt: stamp(10, 3) } },
    ]);
    expect(cards.find((c) => c.connectorId === 'claude-code')).toMatchObject({ installed: 4, used: 4, neverUsed: 0, unlocated: 2 });
  });

  it('lists every opencode agent of one config file, at home and in a repository', async () => {
    const opencode = await subagentsOf('opencode');
    expect(opencode.subagents.map((s) => s.name)).toEqual(['homeOne', 'homeTwo']);
    expect(opencode.projects.map((p) => p.subagents.map((s) => s.name))).toEqual([['ocOne', 'ocTwo']]);
  });

  it('costs only that agent its definitions in that project when a reader throws', async () => {
    const target = connectors.find((c) => c.id === 'claude-code')!;
    const real = target.projectSubagents!.bind(target);
    vi.spyOn(target, 'projectSubagents').mockImplementation((dir) => {
      if (dir === ALPHA) throw new Error('boom');
      return real(dir);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await subagentsOf('claude-code')).projects.map((p) => p.project.displayName)).toEqual(['beta']);
    expect((await subagentsOf('copilot')).projects.map((p) => p.project.displayName)).toEqual(['alpha']);
  });
});

describe('GET /api/extensions — project hooks and plugins', () => {
  const inRepos = async (id: string) => {
    const { hooks, plugins } = await extensionsOf(id);
    return {
      hooks: hooks!.filter((h) => h.projectRef).map((h) => [h.projectRef!.displayName, h.command, h.scope, h.uncommitted]),
      plugins: plugins!.filter((p) => p.projectRef).map((p) => [p.projectRef!.displayName, p.name, p.uncommitted]),
    };
  };
  const SHARED = [
    ['alpha', './alpha-shared.sh', 'project', undefined],
    ['beta', './beta.sh', 'project', undefined],
  ];

  it('lists them with their project, for every agent that reads the file', async () => {
    const both = {
      hooks: [['alpha', './alpha-local.sh', 'project', true], ...SHARED],
      plugins: [['alpha', 'alpha-plugin', undefined], ['alpha', 'local-plugin', true], ['beta', 'beta-plugin', undefined]],
    };
    expect(await inRepos('claude-code')).toEqual(both);
    expect(await inRepos('copilot')).toEqual(both);
    expect((await inRepos('grok')).hooks).toEqual(SHARED);
    const hook = (await extensionsOf('claude-code')).hooks!.find((h) => h.command === './beta.sh')!;
    expect(hook).toMatchObject({ projectRef: ref(BETA), sourcePath: join('~', 'src', 'beta', '.claude', 'settings.json') });
  });

  it('shows neither what a remote project holds nor what lies below the root', async () => {
    const bodies = JSON.stringify([await get('/api/subagents'), await get('/api/extensions')]);
    for (const text of ['far-agent', 'far-hook', 'far-plugin', 'nested-agent']) expect(bodies).not.toContain(text);
  });

  it('shows nothing for an agent that is not set up', async () => {
    const roots = [box.localRoots.copilot, box.localRoots.grok];
    for (const root of roots) rmSync(root, { recursive: true });
    try {
      const subagents = await get<SubagentsResponse>('/api/subagents');
      const extensions = await get<ExtensionsResponse>('/api/extensions');
      const ids = [...subagents.connectors, ...subagents.agents, ...extensions.agents].map((a) => a.connectorId);
      expect(ids).toContain('claude-code');
      expect(ids).not.toContain('copilot');
      expect(ids).not.toContain('grok');
    } finally {
      for (const root of roots) mkdirSync(root, { recursive: true });
    }
  });

  it('keeps the other hooks of a repository that commits thousands of nested quotes', async () => {
    const file = join(BETA, '.codex', 'hooks.json');
    const command = (text: string) => ({ hooks: [{ type: 'command', command: text }] });
    write(file, { hooks: { Stop: [command('"'.repeat(16 * 1024)), command('./after.sh')] } });
    try {
      const hooks = (await inRepos('codex')).hooks;
      expect(hooks).toHaveLength(2);
      expect(hooks).toContainEqual(['beta', './after.sh', 'project', undefined]);
    } finally {
      rmSync(file);
    }
  });

  it('does not repeat a repository plugin that Antigravity installed at home as a link', async () => {
    const plugin = join(ALPHA, '.agents', 'plugins', 'agy-linked');
    const home = join(antigravityHome(), 'config', 'plugins', 'agy-linked');
    write(join(plugin, 'plugin.json'), {});
    write(join(plugin, 'hooks.json'), { guard: { Stop: [{ command: './agy.sh' }] } });
    write(join(plugin, 'mcp_config.json'), { mcpServers: { agySrv: { command: 'npx' } } });
    const rows = async () => {
      const { hooks, plugins, mcpServers } = await extensionsOf('antigravity');
      return [plugins!, hooks!, mcpServers!].map((list) => list.map((row) => row.projectRef?.displayName));
    };
    try {
      expect(await rows()).toEqual([['alpha'], ['alpha'], ['alpha']]);
      link(plugin, home);
      expect(await rows()).toEqual([[undefined], [undefined], [undefined]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(join(ALPHA, '.agents', 'plugins'), { recursive: true });
    }
  });

  it("does not repeat an agent's home settings that link into a repository", async () => {
    const home = join(claudeHome, 'settings.json');
    symlinkSync(join(BETA, '.claude', 'settings.json'), home);
    try {
      const { hooks } = await extensionsOf('claude-code');
      expect(hooks!.filter((h) => h.command === './beta.sh').map((h) => [h.scope, h.projectRef])).toEqual([['user', undefined]]);
      expect((await inRepos('claude-code')).plugins.map(([project]) => project)).toEqual(['alpha', 'alpha']);
      expect((await inRepos('copilot')).hooks).toContainEqual(SHARED[1]);
    } finally {
      rmSync(home);
    }
  });

  it.each([
    ['claude-code', 'CLAUDE_PROJECTS_DIR', '.claude', 'projects', 'settings.json', claudeSettings('./home.sh', 'home-plugin@mk')],
    ['codex', 'CODEX_SESSIONS_DIR', '.codex', 'sessions', 'config.toml', '[plugins."home-plugin@mk"]\nenabled = true\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "./home.sh"\n'],
    ['grok', 'GROK_SESSIONS_DIR', '.grok', 'sessions', 'config.toml', '[plugins]\nenabled = ["home-plugin"]\n'],
  ])('lists the %s home config once when the home dir is itself a project', async (id, env, dir, sessions, file, config) => {
    const saved = process.env[env];
    process.env[env] = join(work, dir, sessions);
    try {
      mkdirSync(process.env[env]!, { recursive: true });
      write(join(work, dir, file), config);
      if (id === 'grok') write(join(work, dir, 'hooks', 'h.json'), claudeSettings('./home.sh', 'x'));
      if (id === 'grok') write(join(work, dir, 'plugins', 'kept', 'hooks', 'hooks.json'), claudeSettings('./kept.sh', 'x'));
      const { hooks, plugins } = await extensionsOf(id);
      expect(hooks!.filter((h) => h.command === './home.sh').map((h) => [h.scope, h.projectRef])).toEqual([['user', undefined]]);
      expect(plugins!.filter((p) => p.projectRef?.cwd === '~')).toEqual([]);
      if (id === 'claude-code') expect((await inRepos('copilot')).plugins.map(([, name]) => name)).toContain('home-plugin');
      if (id === 'grok') {
        expect(hooks!.filter((h) => h.command === './kept.sh')).toHaveLength(1);
        expect(plugins!.filter((p) => p.name === 'kept')).toHaveLength(1);
      }
    } finally {
      process.env[env] = saved;
      rmSync(join(work, dir), { recursive: true, force: true });
    }
  });
});
