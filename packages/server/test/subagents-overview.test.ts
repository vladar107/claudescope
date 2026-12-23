import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SubagentEntry } from '../src/connectors/types.js';
import type {
  ConnectorSubagentEntries,
  ProjectSubagentData,
  SubagentsConnectorInfo,
  SubagentUsageIndex,
} from '../src/data/extensions/subagents.js';
import type { SubagentsResponse } from '@claudescope/shared';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-subagents-')));

process.env.CLAUDESCOPE_HOME = join(work, 'home');

let buildSubagentsResponse: (
  infos: SubagentsConnectorInfo[],
  collected: ConnectorSubagentEntries[],
  usage: SubagentUsageIndex,
  projectData?: ProjectSubagentData,
) => SubagentsResponse;

beforeAll(async () => {
  ({ buildSubagentsResponse } = await import('../src/data/extensions/subagents.js'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function entry(over: Partial<SubagentEntry> & { name: string; path: string }): SubagentEntry {
  return {
    aliases: [],
    origin: 'user',
    realPath: over.path,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

const info = (id: string, label = id): SubagentsConnectorInfo => ({ id, label, supported: true });

const usageIndex = (
  entries: Record<string, Record<string, { calls: number; sessions: number; lastUsedAt?: string }>>,
): SubagentUsageIndex =>
  new Map(Object.entries(entries).map(([agent, byName]) => [agent, new Map(Object.entries(byName))]));

describe('buildSubagentsResponse — usage signal', () => {
  it('leaves usage absent and unlocated empty for an agent whose format names no spawn', () => {
    const collected: ConnectorSubagentEntries[] = [
      { connectorId: 'junie', entries: [entry({ name: 'helper', path: join(work, 'junie', 'agents', 'helper.md') })] },
    ];
    const usage = usageIndex({ junie: { helper: { calls: 3, sessions: 1 }, ghost: { calls: 2, sessions: 1 } } });
    const res = buildSubagentsResponse([info('junie', 'Junie')], collected, usage);
    const agent = res.agents[0]!;
    expect(agent.usageSignal).toBe(false);
    expect(agent.usageNote).toBeDefined();
    expect(agent.subagents[0]!.usage).toBeUndefined();
    expect(agent.unlocated).toEqual([]);
    expect(res.connectors[0]).toMatchObject({ installed: 1, used: 0, neverUsed: 0, unlocated: 0 });
  });
});

describe('buildSubagentsResponse — usage join', () => {
  it('sums spawns recorded under the name and an alias, latest last use', () => {
    const collected: ConnectorSubagentEntries[] = [
      {
        connectorId: 'copilot',
        entries: [entry({ name: 'Code Reviewer', aliases: ['code-reviewer'], path: join(work, 'copilot', 'code-reviewer.agent.md') })],
      },
    ];
    const usage = usageIndex({
      copilot: {
        'Code Reviewer': { calls: 1, sessions: 1, lastUsedAt: '2026-01-01T10:00:00.000Z' },
        'code-reviewer': { calls: 2, sessions: 2, lastUsedAt: '2026-02-01T10:00:00.000Z' },
      },
    });
    const agent = buildSubagentsResponse([info('copilot')], collected, usage).agents[0]!;
    expect(agent.subagents[0]!.usage).toEqual({ calls: 3, sessions: 3, lastUsedAt: '2026-02-01T10:00:00.000Z' });
    expect(agent.unlocated).toEqual([]);
  });

  it("never lets an alias claim the spawns of another definition's name", () => {
    const collected: ConnectorSubagentEntries[] = [
      {
        connectorId: 'claude-code',
        entries: [
          entry({ name: 'reviewer', path: join(work, 'claude', 'agents', 'reviewer.md') }),
          entry({
            name: 'myplug:reviewer',
            aliases: ['reviewer'],
            origin: 'plugin',
            path: join(work, 'plugin', 'agents', 'reviewer.md'),
          }),
        ],
      },
    ];
    const usage = usageIndex({ 'claude-code': { reviewer: { calls: 4, sessions: 2 } } });
    const agent = buildSubagentsResponse([info('claude-code')], collected, usage).agents[0]!;
    const byName = new Map(agent.subagents.map((s) => [s.name, s]));
    expect(byName.get('reviewer')!.usage).toEqual({ calls: 4, sessions: 2 });
    expect(byName.get('myplug:reviewer')!.usage).toBeUndefined();
  });

  it('counts an alias two definitions share for neither, leaving it unlocated', () => {
    const collected: ConnectorSubagentEntries[] = [
      {
        connectorId: 'claude-code',
        entries: ['one', 'two'].map((plugin) =>
          entry({
            name: `${plugin}:reviewer`,
            aliases: ['reviewer'],
            origin: 'plugin',
            path: join(work, plugin, 'agents', 'reviewer.md'),
          }),
        ),
      },
    ];
    const usage = usageIndex({ 'claude-code': { reviewer: { calls: 3, sessions: 1 } } });
    const agent = buildSubagentsResponse([info('claude-code')], collected, usage).agents[0]!;
    expect(agent.subagents.map((s) => s.usage)).toEqual([undefined, undefined]);
    expect(agent.unlocated).toEqual([{ name: 'reviewer', usage: { calls: 3, sessions: 1 } }]);
  });

  it('lists spawned-but-undefined names (built-ins) as unlocated, busiest first', () => {
    const collected: ConnectorSubagentEntries[] = [
      { connectorId: 'claude-code', entries: [entry({ name: 'mine', path: join(work, 'claude', 'agents', 'mine.md') })] },
    ];
    const usage = usageIndex({
      'claude-code': {
        mine: { calls: 1, sessions: 1 },
        Explore: { calls: 2, sessions: 1 },
        'general-purpose': { calls: 5, sessions: 3 },
      },
    });
    const res = buildSubagentsResponse([info('claude-code')], collected, usage);
    expect(res.agents[0]!.unlocated.map((u) => u.name)).toEqual(['general-purpose', 'Explore']);
    expect(res.connectors[0]).toMatchObject({ installed: 1, used: 1, neverUsed: 0, unlocated: 2 });
  });
});

describe('buildSubagentsResponse — shared definitions', () => {
  it('names the other agents that read the same definition, never itself', () => {
    const shared = join(work, 'shared', 'agents', 'helper.md');
    const collected: ConnectorSubagentEntries[] = [
      { connectorId: 'claude-code', entries: [entry({ name: 'helper', path: join(work, 'claude', 'agents', 'helper.md'), realPath: shared })] },
      { connectorId: 'opencode', entries: [entry({ name: 'helper', path: shared, origin: 'shared' })] },
    ];
    const res = buildSubagentsResponse([info('claude-code'), info('opencode')], collected, new Map());
    const byAgent = new Map(res.agents.map((a) => [a.connectorId, a.subagents[0]!]));
    expect(byAgent.get('claude-code')!.visibleTo).toEqual(['opencode']);
    expect(byAgent.get('claude-code')!.realPath).toBe(shared);
    expect(byAgent.get('opencode')!.visibleTo).toEqual(['claude-code']);
    expect(byAgent.get('opencode')!.realPath).toBeUndefined();
  });
});

describe('buildSubagentsResponse — definitions kept in a repository', () => {
  type Usage = Record<string, { calls: number; sessions: number; lastUsedAt?: string }>;
  const REPO_A = join(work, 'a');
  const REPO_B = join(work, 'b');
  const inRepo = (repo: string, name: string, over: Partial<SubagentEntry> = {}) =>
    entry({ name, origin: 'project', path: join(repo, 'agents', `${name}.md`), ...over });

  function build(
    home: ConnectorSubagentEntries[],
    repos: [connectorId: string, cwd: string, entries: SubagentEntry[]][],
    usage: Record<string, Record<string, Usage>>,
  ): SubagentsResponse {
    const ids = [...new Set([...home.map((h) => h.connectorId), ...repos.map(([id]) => id)])];
    return buildSubagentsResponse(ids.map((id) => info(id)), home, new Map(), {
      collected: repos.map(([connectorId, cwd, entries]) => ({
        connectorId,
        project: { id: cwd, cwd, displayName: cwd.slice(-1) },
        entries,
      })),
      usage: new Map(
        Object.entries(usage).map(([id, byCwd]) => [
          id,
          new Map(Object.entries(byCwd).map(([cwd, names]) => [cwd, new Map(Object.entries(names))])),
        ]),
      ),
      detected: new Set(ids),
    });
  }

  it('leaves a name used outside its project unlocated, merged over the projects that lack it', () => {
    const res = build(
      [{ connectorId: 'claude-code', entries: [] }],
      [['claude-code', REPO_A, [inRepo(REPO_A, 'scout')]]],
      {
        'claude-code': {
          [REPO_A]: { scout: { calls: 4, sessions: 2 } },
          [REPO_B]: { scout: { calls: 1, sessions: 1, lastUsedAt: '2026-01-02T00:00:00.000Z' } },
          '': { scout: { calls: 2, sessions: 1, lastUsedAt: '2026-01-03T00:00:00.000Z' } },
        },
      },
    );
    const agent = res.agents[0]!;
    expect(agent.projects.map((p) => [p.project.displayName, p.subagents[0]!.usage])).toEqual([['a', { calls: 4, sessions: 2 }]]);
    expect(agent.unlocated).toEqual([{ name: 'scout', usage: { calls: 3, sessions: 2, lastUsedAt: '2026-01-03T00:00:00.000Z' } }]);
    expect(res.connectors[0]).toMatchObject({ installed: 1, used: 1, neverUsed: 0, unlocated: 1 });
  });

  it('never lets an alias of a project definition claim the spawns of a home definition', () => {
    const agent = build(
      [{ connectorId: 'copilot', entries: [entry({ name: 'review', path: join(work, 'home', 'review.md') })] }],
      [['copilot', REPO_A, [inRepo(REPO_A, 'team-review', { aliases: ['review'] })]]],
      { copilot: { [REPO_A]: { review: { calls: 3, sessions: 1 } } } },
    ).agents[0]!;
    expect(agent.projects[0]!.subagents[0]!.usage).toBeUndefined();
    expect(agent.unlocated).toEqual([]);
  });

  it('lists every agent one file defines, at home and in a repository, but a linked home one only once', () => {
    const homeFile = join(work, 'home', 'opencode.json');
    const repoFile = join(REPO_A, 'opencode.json');
    const many = (file: string, origin: SubagentEntry['origin'], names: string[]) =>
      names.map((name) => entry({ name, origin, path: file }));
    const res = build(
      [{ connectorId: 'opencode', entries: many(homeFile, 'user', ['one', 'two']) }],
      [
        ['opencode', REPO_A, [...many(repoFile, 'project', ['three', 'four']), inRepo(REPO_A, 'one', { realPath: homeFile })]],
        ['opencode', REPO_B, [inRepo(REPO_B, 'two', { realPath: homeFile })]],
      ],
      {},
    );
    const agent = res.agents[0]!;
    expect(agent.subagents.map((s) => s.name)).toEqual(['one', 'two']);
    expect(agent.projects.map((p) => [p.project.displayName, p.subagents.map((s) => s.name)])).toEqual([['a', ['four', 'three']]]);
    expect(res.connectors[0]).toMatchObject({ installed: 4 });
  });

  it('gives no usage to a project definition of an agent whose format names no spawn', () => {
    const agent = build([], [['junie', REPO_A, [inRepo(REPO_A, 'helper')]]], {
      junie: { [REPO_A]: { helper: { calls: 1, sessions: 1 }, ghost: { calls: 1, sessions: 1 } } },
    }).agents[0]!;
    expect(agent.projects[0]!.subagents[0]).not.toHaveProperty('usage');
    expect(agent.unlocated).toEqual([]);
  });
});
