import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentConnector, SkillEntry } from '../src/connectors/types.js';
import type { SkillDirSpec } from '../src/connectors/skill-md.js';
import type {
  ConnectorSkillEntries,
  ProjectSkillData,
  SkillNameAliases,
  SkillsConnectorInfo,
  SkillUsageIndex,
} from '../src/data/extensions/skills.js';
import type { SkillsResponse } from '@claudescope/shared';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-skills-')));

process.env.CLAUDESCOPE_HOME = join(work, 'home');

let claudeCodeSkills: () => SkillEntry[];
let junieSkills: () => SkillEntry[];
let codexSkills: () => SkillEntry[];
let antigravitySkills: () => SkillEntry[];
let grok: AgentConnector;
let readSkillsDir: (spec: SkillDirSpec) => SkillEntry[];
let parseSkillFrontmatter: (raw: string) => { name?: string; description?: string };
let skillNameAliases: (collected: ConnectorSkillEntries[]) => SkillNameAliases;
let skillNameFoldSql: (agentExpr: string, skillExpr: string, aliases: SkillNameAliases) => string;
let buildSkillsResponse: (
  infos: SkillsConnectorInfo[],
  collected: ConnectorSkillEntries[],
  usage: SkillUsageIndex,
  projectData?: ProjectSkillData,
) => SkillsResponse;

beforeAll(async () => {
  ({ readSkillsDir, parseSkillFrontmatter } = await import('../src/connectors/skill-md.js'));
  ({ buildSkillsResponse, skillNameAliases, skillNameFoldSql } = await import('../src/data/extensions/skills.js'));
  ({ claudeCodeSkills } = await import('../src/connectors/claude-code/skills.js'));
  ({ junieSkills } = await import('../src/connectors/junie/skills.js'));
  ({ codexSkills } = await import('../src/connectors/codex/skills.js'));
  ({ antigravitySkills } = await import('../src/connectors/antigravity/skills.js'));
  ({ grokConnector: grok } = await import('../src/connectors/grok/grok.js'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function writeSkill(dir: string, name: string, body: string): string {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), body);
  return skillDir;
}

function caseDir(name: string): string {
  const dir = join(work, 'cases', name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function entry(over: Partial<SkillEntry> & { name: string; path: string }): SkillEntry {
  return {
    origin: 'user',
    dirName: over.name,
    realPath: over.path,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

const info = (id: string, label = id, supported = true): SkillsConnectorInfo => ({
  id,
  label,
  supported,
});

const usageIndex = (
  entries: Record<string, Record<string, { calls: number; sessions: number; lastUsedAt?: string }>>,
): SkillUsageIndex =>
  new Map(Object.entries(entries).map(([agent, byName]) => [agent, new Map(Object.entries(byName))]));

describe('readSkillsDir — symlinks', () => {
  it('reports realPath only for an install reached through a symlink', () => {
    const root = caseDir('symlink');
    const store = join(root, 'skills');
    mkdirSync(store, { recursive: true });
    writeSkill(store, 'plain', '---\nname: plain\ndescription: A plain one\n---\n');
    const target = writeSkill(join(root, 'elsewhere'), 'linked', '---\nname: linked\ndescription: Linked\n---\n');
    symlinkSync(target, join(store, 'linked'), 'dir');

    const entries = readSkillsDir({ dir: store, origin: 'user' });
    const byName = new Map(entries.map((e) => [e.name, e]));
    expect([...byName.keys()].sort()).toEqual(['linked', 'plain']);

    expect(byName.get('plain')!.realPath).toBe(byName.get('plain')!.path);
    expect(byName.get('linked')!.path).toBe(join(store, 'linked'));
    expect(byName.get('linked')!.realPath).toBe(target);

    const res = buildSkillsResponse(
      [info('claude-code', 'Claude Code')],
      [{ connectorId: 'claude-code', entries }],
      new Map(),
    );
    const skills = new Map(res.agents[0]!.skills.map((s) => [s.name, s]));
    expect(skills.get('plain')!.realPath).toBeUndefined();
    expect(skills.get('linked')!.sourcePath).toBe(join(store, 'linked'));
    expect(skills.get('linked')!.realPath).toBe(target);
  });
});

describe('readSkillsDir — frontmatter and entry shapes', () => {
  it('falls back to the dir name when there is no frontmatter', () => {
    const store = join(caseDir('no-frontmatter'), 'skills');
    writeSkill(store, 'bare-skill', '# Bare skill\n\nJust prose, no frontmatter block.\n');
    const [only] = readSkillsDir({ dir: store, origin: 'user' });
    expect(only!.name).toBe('bare-skill');
    expect(only!.description).toBeUndefined();
  });

  it('joins a folded description block and unquotes quoted values', () => {
    expect(
      parseSkillFrontmatter(
        [
          '---',
          'name: "quoted-name"',
          'description: >',
          '  This skill should be used when the user',
          '  asks about time, dates, or anything dated.',
          '---',
          '',
          '# body',
        ].join('\n'),
      ),
    ).toEqual({
      name: 'quoted-name',
      description:
        'This skill should be used when the user asks about time, dates, or anything dated.',
    });
  });

  it("returns {} when the frontmatter block is never closed", () => {
    expect(parseSkillFrontmatter('---\nname: half\ndescription: truncated\n')).toEqual({});
  });

  it('skips dot-entries and, with rootFiles, a root .md carrying no description', () => {
    const store = join(caseDir('root-files'), 'skills');
    writeSkill(store, 'kept', '---\nname: kept\ndescription: Kept\n---\n');
    writeSkill(store, '.system', '---\nname: hidden\ndescription: Hidden\n---\n');
    writeFileSync(join(store, 'described.md'), '---\nname: described\ndescription: A one-filer\n---\n');
    writeFileSync(join(store, 'plain-note.md'), '---\nname: plain-note\n---\n# notes\n');

    const names = readSkillsDir({ dir: store, origin: 'user', rootFiles: true }).map((e) => e.name);
    expect(names.sort()).toEqual(['described', 'kept']);
  });

  it('prefixes a plugin spec so the name matches what the agent invokes', () => {
    const store = join(caseDir('plugin'), 'cache', 'myplug', 'skills');
    writeSkill(store, 'bar', '---\nname: bar\ndescription: Plugin skill\n---\n');
    const [only] = readSkillsDir({
      dir: store,
      origin: 'plugin',
      plugin: { name: 'myplug', marketplace: 'mkt' },
      namePrefix: 'myplug:',
    });
    expect(only!.name).toBe('myplug:bar');
    expect(only!.origin).toBe('plugin');
    expect(only!.plugin).toEqual({ name: 'myplug', marketplace: 'mkt' });
  });

  it('reads frontmatter from the first 16 KB alone, however many links lead to one large file', () => {
    const root = caseDir('large');
    const store = join(root, 'skills');
    const head = (pad: number) => `---\nname: read\ndescription: Read\npad: ${'x'.repeat(pad)}\n---\n`;
    const late = writeSkill(root, 'late', head(16 * 1024).padEnd(1024 * 1024, '\n'));
    mkdirSync(store);
    for (let i = 0; i < 300; i++) symlinkSync(late, join(store, `link${i}`), 'dir');
    const links = readSkillsDir({ dir: store, origin: 'project' });
    expect(links).toHaveLength(300);
    expect(links.filter((e) => e.name !== e.dirName || e.description !== undefined)).toEqual([]);

    const big = join(root, 'big');
    writeSkill(big, 'dir-name', head(15 * 1024).padEnd(3 * 1024 * 1024, 'é'));
    expect(readSkillsDir({ dir: big, origin: 'project' })).toMatchObject([{ name: 'read', dirName: 'dir-name', description: 'Read' }]);
  });

  it('returns [] for an absent dir', () => {
    expect(readSkillsDir({ dir: join(work, 'nope', 'skills'), origin: 'user' })).toEqual([]);
  });
});

describe('claudeCodeSkills — plugin manifest edges', () => {
  const home = dirname(process.env.CLAUDE_PROJECTS_DIR!);
  const manifest = join(home, 'plugins', 'installed_plugins.json');

  function withManifest(json: string): SkillEntry[] {
    mkdirSync(join(home, 'plugins'), { recursive: true });
    writeFileSync(manifest, json);
    return claudeCodeSkills();
  }

  it('keeps the user skills when the manifest is null or malformed', () => {
    writeSkill(join(home, 'skills'), 'own', '---\nname: own\n---\n');
    expect(withManifest('null').map((e) => e.name)).toEqual(['own']);
    expect(withManifest('{"version":2,"plugins":null}').map((e) => e.name)).toEqual(['own']);
    expect(withManifest('{"version":2,"plugins":{"p@m":[null, 7]}}').map((e) => e.name)).toEqual(['own']);
  });

  it('follows only absolute install paths', () => {
    const cache = caseDir('plugin-cache');
    writeSkill(join(cache, 'skills'), 'bar', '---\nname: bar\n---\n');
    const entries = withManifest(
      JSON.stringify({
        version: 2,
        plugins: {
          'rel@m': [{ scope: 'user', installPath: 'packages/server' }],
          'abs@m': [{ scope: 'user', installPath: cache, version: '1.0.0' }],
        },
      }),
    );
    expect(entries.map((e) => e.name)).toEqual(['own', 'abs:bar']);
    expect(entries[1]?.plugin).toEqual({ name: 'abs', marketplace: 'm', version: '1.0.0' });
  });
});

describe('plugin layouts', () => {
  const home = dirname(process.env.CLAUDE_PROJECTS_DIR!);
  const manifest = join(home, 'plugins', 'installed_plugins.json');

  function installClaudePlugin(name: string, root: string): SkillEntry[] {
    mkdirSync(join(home, 'plugins'), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ version: 2, plugins: { [`${name}@m`]: [{ scope: 'user', installPath: root, version: '1.0.0' }] } }));
    return claudeCodeSkills().filter((e) => e.origin === 'plugin');
  }

  it('reads the manifest skills path, commands, and the default dir — all namespaced', () => {
    const root = caseDir('plugin-revdiff');
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'revdiff', skills: './.claude-plugin/skills/', commands: ['./cmds'] }));
    writeSkill(join(root, '.claude-plugin', 'skills'), 'revdiff', '---\nname: revdiff\ndescription: Review diffs.\n---\n');
    writeSkill(join(root, 'skills'), 'extra', '---\nname: extra\n---\n');
    mkdirSync(join(root, 'cmds'), { recursive: true });
    writeFileSync(join(root, 'cmds', 'lint.md'), '---\ndescription: Lint it.\n---\nRun the linter.\n');
    mkdirSync(join(root, 'commands'), { recursive: true });
    writeFileSync(join(root, 'commands', 'ignored.md'), 'replaced by the manifest commands path\n');
    const names = installClaudePlugin('revdiff', root).map((e) => [e.name, e.dirName]);
    expect(names).toEqual([
      ['revdiff:extra', 'extra'],
      ['revdiff:revdiff', 'revdiff'],
      ['revdiff:lint', 'lint'],
    ]);
  });

  it('drops a manifest path that escapes the plugin root', () => {
    const root = caseDir('plugin-escape');
    writeSkill(join(work, 'cases', 'outside-skills'), 'leak', '---\nname: leak\n---\n');
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ skills: ['../outside-skills', '/etc'] }));
    expect(installClaudePlugin('esc', root)).toEqual([]);
  });

  it('falls back to a root SKILL.md when the plugin ships nothing else', () => {
    const root = caseDir('plugin-single');
    writeFileSync(join(root, 'SKILL.md'), '---\ndescription: One skill.\n---\n');
    const entries = installClaudePlugin('solo', root);
    expect(entries.map((e) => [e.name, e.dirName, e.description])).toEqual([['solo:solo', 'solo', 'One skill.']]);
  });

  it('reads the newest cached version of every Codex plugin, namespaced like Claude Code', () => {
    const cache = join(dirname(process.env.CODEX_SESSIONS_DIR!), 'plugins', 'cache');
    const oldV = join(cache, 'mkt', 'tool', '1.0.0');
    const newV = join(cache, 'mkt', 'tool', '2.0.0');
    writeSkill(join(oldV, 'skills'), 'stale', '---\nname: stale\n---\n');
    writeSkill(join(newV, 'skills'), 'history', '---\nname: history\n---\n');
    utimesSync(oldV, new Date('2026-01-01'), new Date('2026-01-01'));
    utimesSync(newV, new Date('2026-06-01'), new Date('2026-06-01'));
    const plugins = codexSkills().filter((e) => e.origin === 'plugin');
    expect(plugins.map((e) => [e.name, e.dirName, e.plugin?.version])).toEqual([['tool:history', 'history', '2.0.0']]);
  });
});

describe('junieSkills — bundled build', () => {
  it('reads the bundled skills of the NEWEST build, compared numerically', () => {
    const versions = join(dirname(process.env.JUNIE_SESSIONS_DIR!), 'versions');
    writeSkill(join(versions, '999.1', 'skills'), 'old', '---\nname: old\n---\n');
    writeSkill(join(versions, '3196.5', 'skills'), 'bundled', '---\nname: bundled\n---\n');
    writeSkill(join(versions, 'not-a-build', 'skills'), 'junk', '---\nname: junk\n---\n');
    expect(junieSkills().map((e) => [e.name, e.origin])).toEqual([['bundled', 'system']]);
  });
});

describe('buildSkillsResponse — dedupe', () => {
  it('names the other agents that see the same install, never itself', () => {
    const shared = join(work, 'agents', 'skills', 'shared-one');
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'claude-code', entries: [entry({ name: 'shared-one', path: shared })] },
      { connectorId: 'codex', entries: [entry({ name: 'shared-one', path: shared, origin: 'shared' })] },
      { connectorId: 'opencode', entries: [] },
    ];
    const res = buildSkillsResponse(
      [info('claude-code', 'Claude Code'), info('codex', 'Codex'), info('opencode', 'opencode')],
      collected,
      new Map(),
    );
    const byId = new Map(res.agents.map((a) => [a.connectorId, a]));
    expect(byId.get('claude-code')!.skills[0]!.visibleTo).toEqual(['codex']);
    expect(byId.get('codex')!.skills[0]!.visibleTo).toEqual(['claude-code']);
  });

  it('collapses two dirs of ONE agent resolving to the same install, first listed wins', () => {
    const real = join(work, 'agents', 'skills', 'dup');
    const collected: ConnectorSkillEntries[] = [
      {
        connectorId: 'opencode',
        entries: [
          entry({ name: 'dup', path: join(work, 'opencode-config', 'skills', 'dup'), realPath: real, origin: 'user' }),
          entry({ name: 'dup', path: real, realPath: real, origin: 'shared' }),
        ],
      },
    ];
    const res = buildSkillsResponse([info('opencode', 'opencode')], collected, new Map());
    const agent = res.agents[0]!;
    expect(agent.skills).toHaveLength(1);
    expect(agent.skills[0]!.origin).toBe('user');
    expect(agent.skills[0]!.sourcePath).toBe(join(work, 'opencode-config', 'skills', 'dup'));
    expect(res.connectors[0]!.installed).toBe(1);
  });
});

describe('buildSkillsResponse — usage attribution', () => {
  const USAGE = { calls: 7, sessions: 3, lastUsedAt: '2026-02-01T10:00:00.000Z' };

  it('attaches usage and derives unlocated for an agent that records invocations', () => {
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'claude-code', entries: [entry({ name: 'now', path: join(work, 'claude', 'skills', 'now') })] },
    ];
    const usage = usageIndex({
      'claude-code': {
        now: USAGE,
        'rarely-used': { calls: 1, sessions: 1 },
        'project-scoped': { calls: 4, sessions: 2 },
      },
    });
    const res = buildSkillsResponse([info('claude-code', 'Claude Code')], collected, usage);
    const agent = res.agents[0]!;
    expect(agent.usageSignal).toBe(true);
    expect(agent.skills[0]!.usage).toEqual(USAGE);
    expect(agent.unlocated.map((u) => u.name)).toEqual(['project-scoped', 'rarely-used']);

    const overview = res.connectors[0]!;
    expect(overview.installed).toBe(1);
    expect(overview.used).toBe(1);
    expect(overview.neverUsed).toBe(0);
    expect(overview.unlocated).toBe(2);
  });

  it('leaves usage absent for an agent whose format records no invocation', () => {
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'future-agent', entries: [entry({ name: 'now', path: join(work, 'future', 'skills', 'now') })] },
    ];
    const usage = usageIndex({ 'future-agent': { now: USAGE, ghost: { calls: 2, sessions: 1 } } });
    const res = buildSkillsResponse([info('future-agent', 'Future')], collected, usage);
    const agent = res.agents[0]!;
    expect(agent.usageSignal).toBe(false);
    expect(agent.usageNote).toBeUndefined();
    expect(agent.skills[0]!.usage).toBeUndefined();
    expect(agent.unlocated).toEqual([]);
    const overview = res.connectors[0]!;
    expect(overview.used).toBe(0);
    expect(overview.neverUsed).toBe(0);
    expect(overview.unlocated).toBe(0);
  });
});

describe('buildSkillsResponse — a registered skill whose load leaves no trace', () => {
  const USED = { calls: 2, sessions: 1 };

  const config = join(dirname(process.env.ANTIGRAVITY_CLI_DIR!), 'config');
  const register = (file: string, paths: string[]): void => {
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, file), JSON.stringify({ entries: paths.map((path) => ({ path })) }));
  };
  afterEach(() => rmSync(config, { recursive: true, force: true }));

  function respond(registered: string[], usage: Record<string, typeof USED>): SkillsResponse {
    register('skills.json', registered);
    return buildSkillsResponse(
      [info('antigravity', 'Antigravity')],
      [{ connectorId: 'antigravity', entries: antigravitySkills() }],
      usageIndex({ antigravity: usage }),
    );
  }
  const plant = (dir: string, name: string): string => writeSkill(dir, name, `---\nname: ${name}\n---\n`);

  it('has unknown usage and is not counted as never used, unlike one under a skills/ folder', () => {
    const root = caseDir('registered');
    const res = respond(
      [
        plant(join(root, 'tools'), 'loose'),
        plant(join(root, 'my-skills'), 'near-miss'),
        plant(join(root, 'kit', 'skills'), 'idle'),
        plant(join(root, 'kit', 'skills'), 'busy'),
        plant(join(root, 'kit', 'skills', 'group'), 'nested'),
      ],
      { busy: USED },
    );
    const rows = res.agents[0]!.skills.map((s) => [s.name, s.usageUnknown, s.usage]);
    expect(rows).toEqual([
      ['busy', undefined, USED],
      ['idle', undefined, undefined],
      ['loose', true, undefined],
      ['near-miss', true, undefined],
      ['nested', undefined, undefined],
    ]);
    expect(res.connectors[0]).toMatchObject({ installed: 5, used: 1, neverUsed: 2 });
  });

  it('covers plugin skills, whose loads are recorded with or without the plugin name', () => {
    const plugin = (root: string): string => {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'plugin.json'), JSON.stringify({ skills: ['./more'] }));
      for (const name of ['busy', 'idle']) plant(join(root, 'skills'), name);
      plant(join(root, 'more'), 'aside');
      return root;
    };
    plugin(join(config, 'plugins', 'inside'));
    register('plugins.json', [plugin(join(caseDir('registered-plugin'), 'outside'))]);

    const res = respond([], { 'inside:busy': USED, busy: { calls: 1, sessions: 1 } });
    const rows = new Map(res.agents[0]!.skills.map((s) => [s.name, s]));
    expect([...rows.keys()].sort()).toEqual(
      ['inside', 'outside'].flatMap((p) => ['aside', 'busy', 'idle'].map((name) => `${p}:${name}`)),
    );
    expect(rows.get('inside:busy')!.usage!.calls).toBeGreaterThanOrEqual(2);
    expect(rows.get('outside:busy')!.usage).toEqual({ calls: 1, sessions: 1 });
    expect([...rows.values()].filter((s) => s.usageUnknown).map((s) => s.name).sort()).toEqual(['inside:aside', 'outside:aside']);
    expect(res.connectors[0]).toMatchObject({ installed: 6, used: 2, neverUsed: 2 });
    expect(res.agents[0]!.unlocated).toEqual([]);
  });

  it('is not credited with the loads of another skill of its name', () => {
    const res = respond([plant(join(caseDir('registered-twin'), 'tools'), 'twin')], { twin: USED });
    expect(res.agents[0]!.skills).toEqual([expect.objectContaining({ name: 'twin', usageUnknown: true })]);
    expect(res.agents[0]!.skills[0]!.usage).toBeUndefined();
    expect(res.connectors[0]).toMatchObject({ used: 0, neverUsed: 0 });
    expect(res.agents[0]!.unlocated).toEqual([{ name: 'twin', usage: USED }]);
  });

  it('leaves the loads of its name to an installed skill that has it', () => {
    const desktop = join(process.env.ANTIGRAVITY_DIR!, 'skills');
    plant(desktop, 'twin');
    try {
      const res = respond([plant(join(caseDir('registered-beside-twin'), 'tools'), 'twin')], { twin: USED });
      const rows = res.agents[0]!.skills.map((s) => [s.sourcePath.startsWith(desktop), s.usageUnknown, s.usage]);
      expect(rows.sort()).toEqual([[false, true, undefined], [true, undefined, USED]]);
      expect(res.agents[0]!.unlocated).toEqual([]);
    } finally {
      rmSync(desktop, { recursive: true, force: true });
    }
  });
});

describe('buildSkillsResponse — skills of Grok plugins', () => {
  const USED = { calls: 2, sessions: 1 };
  const home = dirname(process.env.GROK_SESSIONS_DIR!);
  const repo = caseDir('grok-repo');
  let planted: string[] = [];

  const plant = (path: string, content: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    // An empty folder left behind would still hold its name.
    planted.push(path.endsWith('SKILL.md') ? dirname(path) : path);
  };
  const inPlugin = (root: string, plugin: string, ...skills: string[]): void => {
    for (const name of skills) plant(join(root, 'plugins', plugin, 'skills', name, 'SKILL.md'), '---\nname: frontmatter\n---\n');
  };
  const enable = (...plugins: string[]): void => plant(join(home, 'config.toml'), `[plugins]\nenabled = ${JSON.stringify(plugins)}\n`);

  afterEach(() => {
    for (const path of [home, join(repo, '.grok'), ...planted]) rmSync(path, { recursive: true, force: true });
    planted = [];
  });

  type Row = [name: string, usage: unknown, unknown: true | undefined];
  function respond(recorded: string[]): { atHome: Row[]; inRepo: Row[] } {
    const used = Object.fromEntries(recorded.map((name) => [name, USED]));
    const project = { id: 'repo', cwd: repo, displayName: 'repo' };
    const res = buildSkillsResponse(
      [info('grok')],
      [{ connectorId: 'grok', entries: grok.skills!() }],
      usageIndex({ grok: used }),
      {
        collected: [{ connectorId: 'grok', project, entries: grok.projectSkills!(repo) }],
        usage: new Map([['grok', new Map([[repo, new Map(Object.entries(used))]])]]),
        detected: new Set(['grok']),
      },
    );
    const rows = (skills: { name: string; usage?: unknown; usageUnknown?: true }[] = []): Row[] =>
      skills.map((s) => [s.name, s.usage, s.usageUnknown]);
    return { atHome: rows(res.agents[0]!.skills), inRepo: rows(res.agents[0]!.projects[0]?.skills) };
  }

  const PLACES = [
    { place: 'of the home directory', root: () => home, rows: 'atHome' },
    { place: 'of a repository', root: () => join(repo, '.grok'), rows: 'inRepo' },
  ] as const;

  describe.each(PLACES)('$place', ({ root, rows }) => {
    const usage = (recorded: string[]) => respond(recorded)[rows].filter(([name]) => name.includes(':')).map(([name, used]) => [name, used]);

    it('count a load by plugin and folder, or by the folder alone', () => {
      inPlugin(root(), 'a', 'one', 'two');
      inPlugin(root(), 'b', 'three');
      enable('a', 'b');
      expect(usage(['one', 'a:two', 'frontmatter'])).toEqual([['a:one', USED], ['a:two', USED], ['b:three', undefined]]);
    });

    it.each([
      ['a bundled skill', () => join(home, 'bundled', 'skills', 'same', 'SKILL.md')],
      ...['.grok', '.agents', '.claude', '.cursor'].flatMap((agent): [string, () => string][] => [
        [`a user skill in ~/${agent}`, () => join(dirname(home), agent, 'skills', 'same', 'SKILL.md')],
        [`a user command in ~/${agent}`, () => join(dirname(home), agent, 'commands', 'same.md')],
      ]),
    ])('count no load by the folder alone when it is also the name of %s', (_case, path) => {
      inPlugin(root(), 'a', 'same', 'other');
      enable('a');
      expect(usage(['same', 'other'])).toEqual([['a:other', USED], ['a:same', USED]]);
      plant(path(), 'Text.');
      expect(usage(['same', 'other'])).toEqual([['a:other', USED], ['a:same', undefined]]);
      expect(usage(['a:same'])).toEqual([['a:other', undefined], ['a:same', USED]]);
    });

    it('count no load by a folder that a skill of another plugin has too, unless that plugin is off', () => {
      inPlugin(root(), 'a', 'twin');
      inPlugin(root(), 'b', 'twin');
      enable('a');
      expect(usage(['twin'])).toEqual([['a:twin', USED]]);
      enable('a', 'b');
      expect(usage(['twin'])).toEqual([['a:twin', undefined], ['b:twin', undefined]]);
      expect(usage(['b:twin'])).toEqual([['a:twin', undefined], ['b:twin', USED]]);
    });

    it('have unknown usage when reading their file leaves neither name, and are not counted as never used', () => {
      const plugin = (...rel: string[]) => join(root(), 'plugins', ...rel);
      inPlugin(root(), 'a', 'kept');
      plant(plugin('a', 'plugin.json'), JSON.stringify({ name: 'a', skills: ['skills', 'more'] }));
      plant(plugin('a', 'more', 'aside', 'SKILL.md'), 'Text.');
      plant(plugin('a', 'commands', 'run.md'), 'Text.');
      plant(plugin('folder', 'plugin.json'), JSON.stringify({ name: 'renamed' }));
      inPlugin(root(), 'folder', 'moved');
      enable('a', 'renamed');
      expect(respond(['aside', 'run', 'moved', 'folder:moved'])[rows]).toEqual([
        ['a:aside', undefined, true],
        ['a:kept', undefined, undefined],
        ['a:run', undefined, true],
        ['renamed:moved', undefined, true],
      ]);
    });
  });

  it('give a repository plugin no load of a folder name that an enabled home plugin has too', () => {
    inPlugin(home, 'a', 'twin');
    inPlugin(join(repo, '.grok'), 'r', 'twin');
    enable('r');
    expect(respond(['twin']).inRepo).toEqual([['r:twin', USED, undefined]]);
    enable('a', 'r');
    expect(respond(['twin']).inRepo).toEqual([['r:twin', undefined, undefined]]);
  });
});

describe('buildSkillsResponse — project skills', () => {
  it('leaves project usage absent for an agent whose format records no invocation', () => {
    const cwd = join(work, 'repo');
    const skill = entry({ name: 'now', path: join(cwd, '.agents', 'skills', 'now'), origin: 'project' });
    const res = buildSkillsResponse([info('future-agent', 'Future')], [], new Map(), {
      collected: [{ connectorId: 'future-agent', project: { id: 'repo', cwd, displayName: 'repo' }, entries: [skill] }],
      usage: new Map([['future-agent', new Map([[cwd, usageIndex({ x: { now: { calls: 2, sessions: 1 } } }).get('x')!]])]]),
      detected: new Set(['future-agent']),
    });
    const agent = res.agents[0]!;
    expect(agent.projects[0]!.skills.map((s) => s.name)).toEqual(['now']);
    expect(agent.projects[0]!.skills[0]!.usage).toBeUndefined();
    expect(agent.unlocated).toEqual([]);
  });
});

describe('buildSkillsResponse — who else sees a project skill', () => {
  it('names detected agents with it at home or in that project, never from another project', () => {
    const skill = entry({ name: 'x', path: join(work, 'repo-a', 'x'), origin: 'project' });
    const inRepo = (connectorId: string, id: string) => ({
      connectorId,
      project: { id, cwd: join(work, id), displayName: id },
      entries: [skill],
    });
    const res = buildSkillsResponse(
      [info('claude-code')],
      [
        { connectorId: 'pi', entries: [{ ...skill, origin: 'shared' }] },
        { connectorId: 'opencode', entries: [{ ...skill, origin: 'shared' }] },
      ],
      new Map(),
      {
        collected: [inRepo('claude-code', 'repo-a'), inRepo('grok', 'repo-a'), inRepo('codex', 'repo-b')],
        usage: new Map(),
        detected: new Set(['claude-code', 'pi', 'grok', 'codex']),
      },
    );
    expect(res.agents[0]!.projects[0]!.skills[0]!.visibleTo).toEqual(['grok', 'pi']);
  });
});

describe('buildSkillsResponse — directory-name join', () => {
  it('attaches usage recorded under the directory name to a skill declared under another', () => {
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'codex', entries: [entry({ name: 'PR Review', dirName: 'pr-review', path: join(work, 'codex', 'skills', 'pr-review') })] },
    ];
    const usage = usageIndex({ codex: { 'pr-review': { calls: 4, sessions: 2, lastUsedAt: '2026-02-01T00:00:00.000Z' }, 'PR Review': { calls: 1, sessions: 1, lastUsedAt: '2026-03-01T00:00:00.000Z' } } });
    const res = buildSkillsResponse([info('codex', 'Codex')], collected, usage);
    const skill = res.agents[0]!.skills[0]!;
    expect(skill.usage).toEqual({ calls: 5, sessions: 3, lastUsedAt: '2026-03-01T00:00:00.000Z' });
    expect(res.agents[0]!.unlocated).toEqual([]);
  });

  const PLAN = { calls: 58, sessions: 20, lastUsedAt: '2026-02-01T00:00:00.000Z' };
  const PREFIXED = { calls: 3, sessions: 2, lastUsedAt: '2026-03-01T00:00:00.000Z' };
  const plugin = entry({ name: 'plan:plan', dirName: 'plan', path: '/c/plugins/plan/skills/plan', origin: 'plugin' });
  const standalone = entry({ name: 'plan', path: '/c/skills/plan' });
  const untraced = entry({ name: 'plan', path: '/tools/plan', usageUnknown: true });
  const usageByName = (skills: { name: string; usage?: unknown }[]) => skills.map((s) => [s.name, s.usage]);

  it('credits a load to the skill that goes by the name, not to one whose directory shares it', () => {
    const respond = (usage: Record<string, typeof PLAN>) =>
      buildSkillsResponse(
        [info('claude-code')],
        [{ connectorId: 'claude-code', entries: [plugin, standalone] }],
        usageIndex({ 'claude-code': usage }),
      );
    const bare = respond({ plan: PLAN });
    expect(usageByName(bare.agents[0]!.skills)).toEqual([['plan', PLAN], ['plan:plan', undefined]]);
    expect(bare.agents[0]!.unlocated).toEqual([]);
    expect(bare.connectors[0]).toMatchObject({ installed: 2, used: 1, neverUsed: 1 });

    const both = respond({ plan: PLAN, 'plan:plan': PREFIXED });
    expect(usageByName(both.agents[0]!.skills)).toEqual([['plan', PLAN], ['plan:plan', PREFIXED]]);
  });

  it('is not blocked by a skill of that name whose loads leave no trace', () => {
    const res = buildSkillsResponse(
      [info('antigravity')],
      [{ connectorId: 'antigravity', entries: [untraced, plugin] }],
      usageIndex({ antigravity: { plan: PLAN } }),
    );
    expect(usageByName(res.agents[0]!.skills)).toEqual([['plan', undefined], ['plan:plan', PLAN]]);
    expect(res.agents[0]!.unlocated).toEqual([]);
  });

  it.each([
    { owner: 'a home skill', home: [standalone], beside: [], credited: undefined },
    { owner: 'another skill of the project', home: [], beside: [standalone], credited: undefined },
    { owner: 'only an untraced home skill', home: [untraced], beside: [], credited: PLAN },
  ])('leaves a project skill the loads under its directory name unless owned: $owner', ({ home, beside, credited }) => {
    const cwd = join(work, 'repo');
    const res = buildSkillsResponse(
      [info('antigravity')],
      [{ connectorId: 'antigravity', entries: home }],
      usageIndex({ antigravity: { plan: PLAN } }),
      {
        collected: [{ connectorId: 'antigravity', project: { id: 'repo', cwd, displayName: 'repo' }, entries: [plugin, ...beside] }],
        usage: new Map([['antigravity', new Map([[cwd, new Map([['plan', PLAN]])]])]]),
        detected: new Set(['antigravity']),
      },
    );
    const agent = res.agents[0]!;
    const inProject = new Map(usageByName(agent.projects[0]!.skills) as [string, unknown][]);
    expect(inProject.get('plan:plan')).toEqual(credited);
    if (beside.length > 0) expect(inProject.get('plan')).toEqual(PLAN);
    if (home.length > 0) expect(agent.skills[0]!.usage).toEqual(credited ? undefined : PLAN);
    expect(agent.unlocated).toEqual([]);
  });
});

describe('skillNameAliases', () => {
  it('maps a recorded directory name to the installed name, per agent, unless ambiguous', () => {
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'codex', entries: [
        entry({ name: 'claudescope:history', dirName: 'history', path: '/c/history' }),
        entry({ name: 'now', dirName: 'now', path: '/c/now' }),
        entry({ name: 'a:shared', dirName: 'shared', path: '/c/a/shared' }),
        entry({ name: 'b:shared', dirName: 'shared', path: '/c/b/shared' }),
      ] },
      { connectorId: 'pi', entries: [entry({ name: 'PR Review', dirName: 'pr-review', path: '/p/pr-review' })] },
    ];
    const aliases = skillNameAliases(collected);
    expect([...aliases.get('codex')!]).toEqual([['history', 'claudescope:history']]);
    expect([...aliases.get('pi')!]).toEqual([['pr-review', 'PR Review']]);
    expect(skillNameFoldSql('agent', 'skill', new Map())).toBe('skill');
    expect(skillNameFoldSql('agent', 'skill', aliases)).toBe(
      "CASE WHEN agent = 'codex' AND skill = 'history' THEN 'claudescope:history' WHEN agent = 'pi' AND skill = 'pr-review' THEN 'PR Review' ELSE skill END",
    );
  });

  it('leaves a directory name to the standalone skill that goes by it', () => {
    const plugin = entry({ name: 'p:foo', dirName: 'foo', path: '/g/plugins/p/skills/foo' });
    const fold = (standalone: SkillEntry) =>
      skillNameAliases([{ connectorId: 'antigravity', entries: [plugin, standalone] }]).get('antigravity')?.get('foo');
    expect(fold(entry({ name: 'foo', path: '/g/skills/foo' }))).toBeUndefined();
    expect(fold(entry({ name: 'foo', path: '/tools/foo', usageUnknown: true }))).toBe('p:foo');
  });
});

describe('buildSkillsResponse — card order', () => {
  it('ranks supported-with-skills, then supported-empty, then unsupported', () => {
    const collected: ConnectorSkillEntries[] = [
      { connectorId: 'grok', entries: [entry({ name: 'z-skill', path: join(work, 'grok', 'skills', 'z-skill') })] },
      { connectorId: 'codex', entries: [] },
    ];
    const res = buildSkillsResponse(
      [
        info('junie', 'Junie', false),
        info('codex', 'Codex'),
        info('grok', 'Grok CLI'),
      ],
      collected,
      new Map(),
    );
    expect(res.connectors.map((c) => c.connectorId)).toEqual(['grok', 'codex', 'junie']);
    expect(res.agents.map((a) => a.connectorId)).toEqual(['grok', 'codex']);
  });

  it('previews the most recently updated skill, ties broken by name', () => {
    const skills = [
      entry({ name: 'old', path: join(work, 's', 'old'), updatedAt: '2026-01-01T00:00:00.000Z' }),
      entry({ name: 'b-newest', path: join(work, 's', 'b-newest'), updatedAt: '2026-03-01T00:00:00.000Z', description: 'Newest' }),
      entry({ name: 'a-newest', path: join(work, 's', 'a-newest'), updatedAt: '2026-03-01T00:00:00.000Z', description: 'Also newest' }),
    ];
    const res = buildSkillsResponse(
      [info('claude-code', 'Claude Code')],
      [{ connectorId: 'claude-code', entries: skills }],
      new Map(),
    );
    expect(res.connectors[0]!.preview).toEqual({ name: 'a-newest', description: 'Also newest' });
  });
});
