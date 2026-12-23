import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AgentSkills, SkillsConnectorOverview, SkillsResponse } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-skillsapi-')));
const claudeHome = join(work, 'claude');
const projectsDir = join(claudeHome, 'projects');
const pluginCache = join(work, 'plugin-cache', 'myplug');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const MODEL = 'claude-opus-4-8';
const CWD = '/tmp/skillsapi';
const MAIN = 'skillsMain';
const FORK = 'skillsFork';

type Fork = { sessionId: string; messageUuid: string };

const LAST_CALL_TS = '2026-01-01T10:00:05.000Z';

function asst(opts: {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  messageId: string;
  content: Record<string, unknown>;
  forkedFrom?: Fork;
}): Record<string, unknown> {
  const line: Record<string, unknown> = {
    type: 'assistant',
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: CWD,
    isSidechain: false,
    requestId: `req_${opts.uuid}`,
    message: {
      id: opts.messageId,
      role: 'assistant',
      model: MODEL,
      content: [opts.content],
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  };
  if (opts.forkedFrom) line.forkedFrom = opts.forkedFrom;
  return line;
}

const skillCall = (id: string, skill: string) => ({
  type: 'tool_use',
  id,
  name: 'Skill',
  input: { skill },
});

function lines(sessionId: string, forkedFrom?: Fork): unknown[] {
  const ff = forkedFrom ? { forkedFrom } : {};
  return [
    { type: 'ai-title', sessionId, aiTitle: `Session ${sessionId}` },
    {
      type: 'user',
      uuid: 'm-u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: CWD,
      isSidechain: false,
      message: { role: 'user', content: 'use the skills' },
      ...ff,
    },
    asst({ uuid: 'm-a1', parentUuid: 'm-u1', sessionId, timestamp: '2026-01-01T10:00:01.000Z', messageId: 'msg_1', content: { type: 'text', text: 'on it' }, ...ff }),
    asst({ uuid: 'm-a2', parentUuid: 'm-u1', sessionId, timestamp: '2026-01-01T10:00:01.100Z', messageId: 'msg_1', content: skillCall('tu_foo', 'foo'), ...ff }),
    asst({ uuid: 'm-a3', parentUuid: 'm-u1', sessionId, timestamp: '2026-01-01T10:00:01.200Z', messageId: 'msg_1', content: skillCall('tu_bar', 'myplug:bar'), ...ff }),
    asst({ uuid: 'm-a5', parentUuid: 'm-u1', sessionId, timestamp: '2026-01-01T10:00:01.300Z', messageId: 'msg_5', content: skillCall('tu_bar2', 'bar'), ...ff }),
    {
      type: 'user',
      uuid: 'm-u2',
      parentUuid: 'm-a3',
      sessionId,
      timestamp: '2026-01-01T10:00:02.000Z',
      cwd: CWD,
      isSidechain: false,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_foo', content: 'foo loaded' },
          { type: 'tool_result', tool_use_id: 'tu_bar', content: 'bar loaded' },
        ],
      },
      ...ff,
    },
    asst({ uuid: 'm-a4', parentUuid: 'm-u2', sessionId, timestamp: LAST_CALL_TS, messageId: 'msg_2', content: skillCall('tu_gone', 'gone'), ...ff }),
  ];
}

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
}

function writeFixtures(): void {
  const userSkills = join(claudeHome, 'skills');
  writeSkill(userSkills, 'foo', 'The used user skill');
  writeSkill(userSkills, 'unused', 'Installed but never invoked');

  writeSkill(join(pluginCache, 'skills'), 'bar', 'A plugin-shipped skill');
  mkdirSync(join(claudeHome, 'plugins'), { recursive: true });
  writeFileSync(
    join(claudeHome, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'myplug@marketplace-x': [{ scope: 'user', installPath: pluginCache, version: '1.2.3' }],
      },
    }),
  );

  const proj = join(projectsDir, 'enc-skillsapi');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, `${MAIN}.jsonl`), jsonl(lines(MAIN)));
  writeFileSync(
    join(proj, `${FORK}.jsonl`),
    jsonl(lines(FORK, { sessionId: MAIN, messageUuid: 'm-a4' })),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let body: SkillsResponse;
let claude: AgentSkills;
let overview: SkillsConnectorOverview;

beforeAll(async () => {
  writeFixtures();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();

  body = (await app.inject({ method: 'GET', url: '/api/skills' })).json() as SkillsResponse;
  claude = body.agents.find((a) => a.connectorId === 'claude-code')!;
  overview = body.connectors.find((c) => c.connectorId === 'claude-code')!;
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('GET /api/skills', () => {
  it('does not detect an agent that merely reads another agent\'s skills dir', () => {
    expect(body.connectors.map((c) => c.connectorId)).not.toContain('opencode');
    expect(body.agents.map((a) => a.connectorId)).not.toContain('opencode');
  });

  it('lists the user and plugin skills the sandboxed home dir holds', () => {
    expect(claude.usageSignal).toBe(true);
    expect(claude.skills.map((s) => s.name)).toEqual(['foo', 'myplug:bar', 'unused']);

    const bar = claude.skills.find((s) => s.name === 'myplug:bar')!;
    expect(bar.origin).toBe('plugin');
    expect(bar.plugin).toEqual({ name: 'myplug', marketplace: 'marketplace-x', version: '1.2.3' });
    expect(bar.description).toBe('A plugin-shipped skill');
    expect(bar.sourcePath).toBe(join(pluginCache, 'skills', 'bar'));
  });

  it('joins indexed usage by name, including the plugin:skill form', () => {
    const byName = new Map(claude.skills.map((s) => [s.name, s]));
    expect(byName.get('foo')!.usage).toMatchObject({ calls: 1, sessions: 1 });
    expect(byName.get('myplug:bar')!.usage).toMatchObject({ calls: 2, sessions: 1 });
    expect(claude.unlocated.map((u) => u.name)).not.toContain('bar');
    expect(byName.get('unused')!.usage).toBeUndefined();

    const lastUsedAt = byName.get('foo')!.usage!.lastUsedAt!;
    expect(typeof lastUsedAt).toBe('string');
    expect(new Date(lastUsedAt).toISOString()).toBe(lastUsedAt);
  });

  it('excludes the fork copy from the call counts', () => {
    const byName = new Map(claude.skills.map((s) => [s.name, s]));
    expect(byName.get('foo')!.usage!.calls).toBe(1);
    expect(byName.get('foo')!.usage!.sessions).toBe(1);
    expect(claude.unlocated[0]!.usage.calls).toBe(1);
    expect(claude.unlocated[0]!.usage.sessions).toBe(1);
  });

  it('reports an invoked-but-uninstalled skill as unlocated, with its last use', () => {
    expect(claude.unlocated.map((u) => u.name)).toEqual(['gone']);
    expect(claude.unlocated[0]!.usage.lastUsedAt).toBe(LAST_CALL_TS);
  });

  it('folds the bare directory name into the plugin skill on the analytics chart too', async () => {
    const res = (await app.inject({ method: 'GET', url: '/api/analytics/tools?kind=skill' })).json() as {
      rows: { tool: string; agent: string; count: number }[];
    };
    const names = res.rows.map((r) => r.tool);
    expect(names).not.toContain('bar');
    expect(res.rows.find((r) => r.tool === 'myplug:bar')).toMatchObject({ agent: 'claude-code', count: 2 });
  });

  it('rolls the same figures up into the landing card', () => {
    expect(overview.supported).toBe(true);
    expect(overview.usageSignal).toBe(true);
    expect(overview.installed).toBe(3);
    expect(overview.used).toBe(2);
    expect(overview.neverUsed).toBe(1);
    expect(overview.unlocated).toBe(1);
  });
});
