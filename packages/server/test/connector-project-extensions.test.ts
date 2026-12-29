import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravityHome } from '../src/settings.js';
import { manifestPaths, readPluginSkills } from '../src/connectors/plugin-skills.js';
import { connectors } from '../src/connectors/registry.js';
import {
  ALL_PROJECT_HOOK_FILES,
  ALL_PROJECT_MCP_FILES,
  ALL_PROJECT_PLUGIN_SOURCES,
  ALL_PROJECT_SKILL_DIRS,
  ALL_PROJECT_SUBAGENT_FILES,
  KEPT_PLUGINS,
  PROJECT_LOCATIONS,
} from './project-locations.js';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-project-locations-')));
const repo = join(work, 'repo');
const UNDECLARED_SKILL_DIRS = ['skills', '.codex/skills', '.cursor/skills', 'packages/app/.claude/skills', 'packages/app/.agents/skills'];

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function mcpConfig(rel: string): string {
  if (rel.endsWith('.toml')) return '[mcp_servers.srv]\ncommand = "npx"\n';
  const key = rel.includes('opencode') ? 'mcp' : 'mcpServers';
  const server = key === 'mcp' ? '{ "type": "local", "command": ["npx"] }' : '{ "command": "npx" }';
  return rel.endsWith('.jsonc')
    ? `{\n  // in-repo config\n  "${key}": { "srv": ${server}, },\n}\n`
    : `{ "${key}": { "srv": ${server} } }`;
}

beforeAll(() => {
  for (const dir of [...ALL_PROJECT_SKILL_DIRS, ...UNDECLARED_SKILL_DIRS]) {
    write(`${dir}/top/SKILL.md`, '---\nname: top\n---\n');
    write(`${dir}/group/deep/SKILL.md`, '---\nname: deep\n---\n');
  }
  for (const file of ALL_PROJECT_MCP_FILES) {
    write(file, mcpConfig(file));
    write(`packages/app/${file}`, mcpConfig(file));
  }
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('project locations', () => {
  it('are stated for every registered connector', () => {
    expect(Object.keys(PROJECT_LOCATIONS).sort()).toEqual(connectors.map((c) => c.id).sort());
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads skills from exactly its own dirs', (id, c) => {
    const { skillDirs, recursiveSkillDirs = [] } = PROJECT_LOCATIONS[id]!;
    const entries = c.projectSkills?.(repo) ?? [];
    expect(entries.map((e) => relative(repo, e.path)).sort()).toEqual(
      [...skillDirs.map((d) => join(d, 'top')), ...recursiveSkillDirs.map((d) => join(d, 'group', 'deep'))].sort(),
    );
    expect(entries.every((e) => e.origin === 'project')).toBe(true);
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads MCP servers from exactly its own files', (id, c) => {
    const { mcpFiles } = PROJECT_LOCATIONS[id]!;
    expect(Boolean(c.projectMcpServers)).toBe(mcpFiles.length > 0);
    const servers = c.projectMcpServers?.(repo) ?? [];
    expect(servers.map((s) => relative(repo, s.sourcePath)).sort()).toEqual(mcpFiles.map((f) => join(f)).sort());
    for (const s of servers) {
      expect(s).toMatchObject({ name: 'srv', command: 'npx', scope: 'project', project: repo });
    }
  });
});

describe('in-repo MCP config that must not be read', () => {
  const LIMIT = 1024 * 1024;

  it.each(connectors.filter((c) => c.projectMcpServers).map((c) => [c.id, c] as const))(
    '%s reads a config of exactly 1 MiB and skips a larger one',
    (id, c) => {
      const dir = join(work, `sized-${id}`);
      const { mcpFiles } = PROJECT_LOCATIONS[id]!;
      const plant = (bytes: number): void => {
        for (const file of mcpFiles) {
          mkdirSync(dirname(join(dir, file)), { recursive: true });
          writeFileSync(join(dir, file), mcpConfig(file).padEnd(bytes, '\n'));
        }
      };
      plant(LIMIT);
      expect(c.projectMcpServers!(dir)).toHaveLength(mcpFiles.length);
      plant(LIMIT + 1);
      expect(c.projectMcpServers!(dir)).toEqual([]);
    },
  );

  // Out of process, so a read that never returns is a failure and not a hung test run.
  it.skipIf(process.platform === 'win32').each(['device', 'fifo', 'directory'])('returns promptly past a %s', (kind) => {
    const dir = join(work, `special-${kind}`);
    mkdirSync(dir);
    for (const ext of ['json', 'toml']) {
      const bad = join(dir, `bad.${ext}`);
      if (kind === 'device') symlinkSync('/dev/zero', bad);
      else if (kind === 'fifo') execFileSync('mkfifo', [bad]);
      else mkdirSync(bad);
    }
    writeFileSync(join(dir, 'real.json'), mcpConfig('.mcp.json'));
    writeFileSync(join(dir, 'real.toml'), mcpConfig('config.toml'));
    symlinkSync('real.json', join(dir, 'ok.json'));
    symlinkSync('real.toml', join(dir, 'ok.toml'));

    const reader = pathToFileURL(join(import.meta.dirname, '../src/connectors/project-extensions.ts')).href;
    const script = `
      import { projectMcpJson, projectMcpKey } from ${JSON.stringify(reader)};
      const dir = ${JSON.stringify(dir)};
      const json = projectMcpJson(dir, ['bad.json', 'ok.json']);
      const toml = projectMcpKey(dir, ['bad.toml', 'ok.toml'], 'mcp_servers');
      const keyed = projectMcpKey(dir, ['bad.json', 'ok.json'], 'mcpServers');
      console.log(JSON.stringify([json, toml, keyed].map((l) => l.map((s) => s.sourcePath))));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      timeout: 8_000,
      killSignal: 'SIGKILL',
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([[join(dir, 'ok.json')], [join(dir, 'ok.toml')], [join(dir, 'ok.json')]]);
  }, 15_000);
});

describe("pi's recursive project skills", () => {
  it('descend only into dirs that really are in the project, while a direct link may leave it', () => {
    const dir = join(work, 'recursive');
    const outside = join(work, 'recursive-outside');
    const skill = (path: string): void => {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), '# skill\n');
    };
    const skills = join(dir, '.pi', 'skills');
    skill(join(skills, 'group', 'nested'));
    skill(join(dir, 'vendor', 'internal'));
    skill(join(outside, 'collection', 'leaked'));
    skill(join(outside, 'single'));
    symlinkSync(join(outside, 'collection'), join(skills, 'escape'), 'dir');
    symlinkSync(join(outside, 'collection'), join(skills, 'group', 'deep-escape'), 'dir');
    symlinkSync(join(dir, 'vendor'), join(skills, 'vendored'), 'dir');
    symlinkSync(join(outside, 'single'), join(skills, 'direct'), 'dir');
    const alias = join(work, 'recursive-alias');
    symlinkSync(dir, alias, 'dir');

    const pi = connectors.find((c) => c.id === 'pi')!;
    for (const root of [dir, alias]) {
      expect(pi.projectSkills!(root).map((e) => e.dirName).sort(), root).toEqual(['direct', 'internal', 'nested']);
    }
  });
});

const connector = (id: string) => connectors.find((c) => c.id === id)!;

function plant(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

const agentMd = (name: string): string => `---\nname: ${name}\ndescription: d\n---\nPrompt.\n`;
const slug = (rel: string): string => rel.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-/, '');

// Whatever the agent reads from that path: every row it yields can be traced to the file by its source path.
function repoFile(rel: string): string | object {
  const id = slug(rel);
  const nested = { Stop: [{ hooks: [{ type: 'command', command: './stop.sh' }] }] };
  const flat = { agentStop: [{ type: 'command', bash: './stop.sh' }] };
  if (rel.endsWith('.md')) return agentMd(id);
  if (rel.includes('/agents/')) return `name = "${id}"\n`;
  if (rel.endsWith('.codex/config.toml')) {
    return `[plugins."${id}@mk"]\nenabled = true\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "./stop.sh"\n`;
  }
  if (rel.endsWith('.grok/config.toml')) return `[plugins]\nenabled = ["${id}"]\npaths = ["tools/grok-registered"]\n`;
  if (rel.includes('opencode.json')) return { agent: { [id]: { description: 'd' } }, plugin: [`pkg-${id}`] };
  if (rel.endsWith('.pi/settings.json')) return { packages: ['npm:left-pad'] };
  if (rel.endsWith('.junie/extensions.json')) return { mk: { extensions: [id] } };
  if (rel.includes('.agents/') || rel.includes('tools/registered')) return { guard: { Stop: [{ command: './stop.sh' }] } };
  if (rel.includes('.github/')) return { version: 1, hooks: flat, enabledPlugins: { [`${id}@mk`]: true } };
  if (rel.endsWith('.json')) return { hooks: nested, enabledPlugins: { [`${id}@mk`]: true } };
  return 'export default {}';
}

const REPO_FILES = [
  ...new Set([...ALL_PROJECT_SUBAGENT_FILES, ...ALL_PROJECT_HOOK_FILES, ...ALL_PROJECT_PLUGIN_SOURCES]),
].filter((rel) => !KEPT_PLUGINS.includes(rel));

const UNREAD_FILES = [
  'agents/top.md',
  '.agents/top.md',
  '.agents/agents/boxed/notes.md',
  '.agents/agents/group/deep.md',
  '.agents/hooks/a.json',
  '.agents/plugins/no-manifest/hooks.json',
  '.claude/plugins/marketplaces/hooks/hooks.json',
  '.codex/agents/group/deep.toml',
  '.codex/agents/top.md',
  '.freehand/agents/top.md',
  '.freehand/config.json',
  '.github/agents/group/deep.md',
  '.github/hooks/group/a.json',
  '.grok/agents/group/deep.md',
  '.grok/hooks.json',
  '.grok/plugins/marketplaces/hooks/hooks.json',
  '.junie/agents/group/more/deeper.md',
  '.junie/config.json',
  '.junie/hooks.json',
  '.opencode/hooks.json',
  '.pi/agents/flow.chain.md',
  '.pi/hooks.json',
  ...REPO_FILES.map((rel) => `packages/app/${rel}`),
];

describe('subagents, hooks and plugins kept in a repository', () => {
  const dir = join(work, 'kinds');
  const sources = (rows: { sourcePath: string }[]) => rows.map((r) => relative(dir, r.sourcePath)).sort();

  beforeAll(() => {
    for (const rel of [...REPO_FILES, ...UNREAD_FILES]) plant(join(dir, rel), repoFile(rel));
    plant(join(dir, '.agents/plugins/kept/plugin.json'), {});
    plant(join(dir, '.agents/plugins.json'), { entries: [{ path: 'tools' }] });
    plant(join(dir, 'tools/registered/plugin.json'), {});
    plant(join(dir, '.claude/agents/nameless.md'), '---\ndescription: d\n---\n');
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads subagents from exactly its own files', (id, c) => {
    const { subagentFiles } = PROJECT_LOCATIONS[id]!;
    expect(Boolean(c.projectSubagents)).toBe(subagentFiles !== undefined);
    const entries = c.projectSubagents?.(dir) ?? [];
    expect(entries.map((e) => relative(dir, e.path)).sort()).toEqual([...(subagentFiles ?? [])].map((f) => join(f)).sort());
    expect(entries.filter((e) => e.origin !== 'project')).toEqual([]);
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads hooks from exactly its own files', (id, c) => {
    const { hookFiles } = PROJECT_LOCATIONS[id]!;
    expect(Boolean(c.projectHooks)).toBe(hookFiles !== undefined);
    const hooks = c.projectHooks?.(dir) ?? [];
    expect(sources(hooks)).toEqual([...(hookFiles ?? [])].map((f) => join(f)).sort());
    for (const h of hooks) {
      const bundled = /plugins|tools/.test(h.sourcePath);
      expect(h).toMatchObject({ command: './stop.sh', scope: bundled ? 'plugin' : 'project' });
      expect(h.uncommitted, h.sourcePath).toBe(h.sourcePath.endsWith('.local.json') ? true : undefined);
    }
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads plugins from exactly its own sources', (id, c) => {
    const { pluginSources } = PROJECT_LOCATIONS[id]!;
    expect(Boolean(c.projectPlugins)).toBe(pluginSources !== undefined);
    const plugins = c.projectPlugins?.(dir) ?? [];
    expect(sources(plugins)).toEqual([...(pluginSources ?? [])].map((f) => join(f)).sort());
    for (const p of plugins) {
      expect(p.uncommitted, p.sourcePath).toBe(p.sourcePath.endsWith('.local.json') ? true : undefined);
    }
  });

  it('names a Claude Code agent by its frontmatter only and a Copilot one by its file', () => {
    const claude = connector('claude-code').projectSubagents!(dir);
    expect(claude.map((e) => [e.name, e.aliases])).toEqual(
      expect.arrayContaining([[slug('.claude/agents/top.md'), []]]),
    );
    expect(connector('copilot').projectSubagents!(dir).map((e) => e.name).sort()).toEqual(['plain', 'top']);
  });

  it("lists what a plugin kept in Grok's repository dir brings, and its switch once", () => {
    const own = join(work, 'grok-kept');
    const root = join(own, '.grok', 'plugins', 'kept');
    plant(
      join(own, '.grok/config.toml'),
      '[plugins]\nenabled = ["kept", "elsewhere"]\ndisabled = ["muted"]\n[mcp_servers.grokSrv]\ncommand = "npx"\n',
    );
    plant(join(own, '.mcp.json'), { mcpServers: { sharedSrv: { command: 'npx' } } });
    plant(join(own, '.cursor/mcp.json'), { mcpServers: { cursorSrv: { command: 'npx' } } });
    plant(join(root, '.mcp.json'), { mcpServers: { keptSrv: { command: 'npx' } } });
    plant(join(root, 'hooks/hooks.json'), repoFile('hooks.json'));
    plant(join(own, '.grok/plugins/muted/.mcp.json'), { mcpServers: { mutedSrv: { command: 'npx' } } });

    const grok = connector('grok');
    expect(grok.projectPlugins!(own).map((p) => [p.name, p.enabled, p.installed]).sort()).toEqual([
      ['elsewhere', true, false],
      ['kept', true, undefined],
      ['muted', false, undefined],
    ]);
    const servers = grok.projectMcpServers!(own);
    expect(servers.map((s) => [s.name, s.scope, s.plugin?.name, s.enabled]).sort()).toEqual([
      ['cursorSrv', 'project', undefined, undefined],
      ['grokSrv', 'project', undefined, undefined],
      ['keptSrv', 'plugin', 'kept', undefined],
      ['mutedSrv', 'plugin', 'muted', false],
      ['sharedSrv', 'project', undefined, undefined],
    ]);
    expect(grok.projectHooks!(own).map((h) => [h.scope, h.plugin?.name])).toEqual([['plugin', 'kept']]);
  });

  it("lists what plugins kept in Antigravity's repository dir bring, switched by config.json, then by their own manifest", () => {
    const own = join(work, 'antigravity-kept');
    const plugins = join(own, '.agents', 'plugins');
    const hooksOf = (command: string) => ({ guard: { Stop: [{ command }] } });
    const manifests = { native: '.antigravity-plugin/plugin.json', gemini: '.gemini-plugin/plugin.json', plain: 'plugin.json' };
    for (const [name, manifest] of Object.entries(manifests)) {
      plant(join(plugins, name, manifest), { version: '1.2', description: name, disabled: name === 'gemini' });
      plant(join(plugins, name, 'hooks.json'), hooksOf(`./${name}.sh`));
      plant(join(plugins, name, 'mcp_config.json'), { mcpServers: { [`${name}Srv`]: { command: 'npx' } } });
    }
    plant(join(own, 'elsewhere/plugin.json'), {});
    symlinkSync(join(own, 'elsewhere'), join(plugins, 'linked'), 'dir');
    plant(join(own, '.agents/hooks.json'), { ...hooksOf('./on.sh'), muted: { enabled: false, Stop: [{ command: './off.sh' }] } });
    const states = join(antigravityHome(), 'config', 'config.json');
    plant(states, { plugins: { native: { enabled: false }, gemini: { enabled: true } } });

    try {
      const c = connector('antigravity');
      expect(c.projectPlugins!(own).map((p) => [p.name, p.version, p.description, p.enabled, p.contents])).toEqual([
        ['gemini', '1.2', 'gemini', undefined, { skills: 0, mcpServers: 1, hooks: 1 }],
        ['native', '1.2', 'native', false, { skills: 0, mcpServers: 1, hooks: 1 }],
        ['plain', '1.2', 'plain', undefined, { skills: 0, mcpServers: 1, hooks: 1 }],
      ]);
      expect(c.projectHooks!(own).map((h) => [h.command, h.scope, h.plugin?.name, h.enabled]).sort()).toEqual([
        ['./gemini.sh', 'plugin', 'gemini', undefined],
        ['./native.sh', 'plugin', 'native', false],
        ['./off.sh', 'project', undefined, false],
        ['./on.sh', 'project', undefined, undefined],
        ['./plain.sh', 'plugin', 'plain', undefined],
      ]);
      expect(c.projectMcpServers!(own).map((m) => [m.name, m.scope, m.plugin?.name, m.enabled])).toEqual([
        ['geminiSrv', 'plugin', 'gemini', undefined],
        ['nativeSrv', 'plugin', 'native', false],
        ['plainSrv', 'plugin', 'plain', undefined],
      ]);
    } finally {
      rmSync(states);
    }
  });
});

describe('plugin switches in a repository', () => {
  const homeOf = (env: string) => dirname(process.env[env]!);
  const claudeHome = homeOf('CLAUDE_PROJECTS_DIR');
  const settings = (enabledPlugins: unknown) => ({ enabledPlugins });
  const manifest = (description: string) => ({ name: 'x', description, mcpServers: { one: { command: 'npx' } } });

  it('lets the local file win over the shared one, in one row that says where it came from', () => {
    const dir = join(work, 'switch-order');
    plant(join(dir, '.claude/settings.json'), settings({ 'both@mk': true, 'shared@mk': false }));
    plant(join(dir, '.claude/settings.local.json'), settings({ 'both@mk': false }));
    const rows = connector('claude-code').projectPlugins!(dir);
    expect(rows.map((p) => [p.name, p.marketplace, p.enabled, p.uncommitted]).sort()).toEqual([
      ['both', 'mk', false, true],
      ['shared', 'mk', false, undefined],
    ]);
    expect(rows.find((p) => p.name === 'both')!.sourcePath).toBe(join(dir, '.claude/settings.local.json'));
  });

  it("takes this project's install, then one made for no project, never another project's", () => {
    const dir = join(work, 'switch-installs');
    const install = (tag: string, projectPath?: string) => {
      const installPath = join(claudeHome, 'plugins', 'cache', 'mk', tag);
      plant(join(installPath, '.claude-plugin/plugin.json'), manifest(tag));
      return { installPath, version: tag, ...(projectPath ? { projectPath } : {}) };
    };
    plant(join(claudeHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'mine@mk': [install('other-1', '/elsewhere'), install('user-1'), install('here-1', dir)],
        'fallback@mk': [install('other-2', '/elsewhere'), install('user-2')],
        'foreign@mk': [install('other-3', '/elsewhere')],
      },
    });
    plant(join(dir, '.claude/settings.json'), settings({ 'mine@mk': true, 'fallback@mk': true, 'foreign@mk': true, 'none@mk': true }));

    const rows = new Map(connector('claude-code').projectPlugins!(dir).map((p) => [p.name, p]));
    expect(rows.get('mine')).toMatchObject({ version: 'here-1', description: 'here-1', contents: { mcpServers: 1 } });
    expect(rows.get('fallback')).toMatchObject({ version: 'user-2', description: 'user-2' });
    for (const name of ['mine', 'fallback']) expect(rows.get(name)!.installed, name).toBeUndefined();
    for (const name of ['foreign', 'none']) {
      expect(rows.get(name), name).toMatchObject({ enabled: true, installed: false });
      for (const key of ['version', 'description', 'contents']) expect(rows.get(name), name).not.toHaveProperty(key);
    }
  });

  it('marks a home row as project-scoped only when every install of the plugin names a project', () => {
    const install = (tag: string, projectPath?: string) => {
      const installPath = join(claudeHome, 'plugins', 'cache', 'scoped', tag);
      mkdirSync(installPath, { recursive: true });
      return { installPath, version: tag, ...(projectPath ? { projectPath } : {}) };
    };
    plant(join(claudeHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'only@mk': [install('o1', '/one'), install('o2', '/two')],
        'mixed@mk': [install('m1', '/one'), install('m2')],
        'user@mk': [install('u1')],
      },
    });
    const rows = connector('claude-code').plugins!();
    expect(rows.map((p) => [p.version, p.scope]).sort()).toEqual([
      ['m1', undefined],
      ['m2', undefined],
      ['o1', 'project'],
      ['o2', 'project'],
      ['u1', undefined],
    ]);
  });

  it('keeps the first 500 distinct valid keys of a project, which a later file can still switch', () => {
    const dir = join(work, 'switch-many');
    const many = Array.from({ length: 600 }, (_, i) => [`p${i}@mk`, true]);
    plant(join(dir, '.claude/settings.json'), settings({ 'not valid@mk': true, ...Object.fromEntries(many) }));
    plant(join(dir, '.claude/settings.local.json'), settings({ 'p499@mk': false, 'late@mk': true }));
    const rows = connector('claude-code').projectPlugins!(dir);
    expect(rows.map((p) => p.name)).toEqual(Array.from({ length: 500 }, (_, i) => `p${i}`));
    expect(rows.filter((p) => !p.enabled || p.uncommitted).map((p) => p.name)).toEqual(['p499']);
  });

  it.each([
    ['codex', 'CODEX_SESSIONS_DIR', 'plugins/cache/mk/pl/1.0', '.codex/config.toml', '[plugins."pl@mk"]\nenabled = false\n[plugins."gone@mk"]\nenabled = false\n'],
    ['copilot', 'COPILOT_SESSIONS_DIR', 'installed-plugins/mk/pl', '.github/copilot/settings.json', settings({ 'pl@mk': false, 'gone@mk': false })],
    ['junie', 'JUNIE_SESSIONS_DIR', 'extensions/mk/pl', '.junie/extensions.json', { mk: { extensions: ['pl', 'gone'] } }],
    // Grok goes by the manifest name, not by the folder.
    ['grok', 'GROK_SESSIONS_DIR', 'plugins/folder', '.grok/config.toml', '[plugins]\ndisabled = ["pl", "gone"]\n'],
  ])('describes a %s plugin from the copy on this machine, if any', (id, env, copy, file, config) => {
    const dir = join(work, `switch-${id}`);
    plant(join(homeOf(env), copy, '.claude-plugin/plugin.json'), { ...manifest('from home'), ...(id === 'grok' ? { name: 'pl' } : {}) });
    plant(join(dir, file), config);
    const rows = connector(id).projectPlugins!(dir);
    expect(rows.map((p) => [p.name, p.enabled, p.installed, p.description, p.contents?.mcpServers]).sort()).toEqual([
      ['gone', id === 'junie', false, undefined, undefined],
      ['pl', id === 'junie', undefined, 'from home', 1],
    ]);
  });

  it('drops keys that are not a plain plugin id, and switches that are not booleans', () => {
    const dir = join(work, 'switch-keys');
    const bad = ['../../etc@mk', 'pl@../mk', 'a/b@mk', 'a b@mk', 'pl@mk@mk', '@mk', '', 'https://u:pw@h.test/p', 'x'.repeat(5000)];
    const switches = { ...Object.fromEntries(bad.map((k) => [k, true])), 'text@mk': 'yes', 'list@mk': ['1.0'], 'ok-1.x@m_k': true };
    plant(join(dir, '.claude/settings.json'), settings(switches));
    plant(join(dir, '.junie/extensions.json'), { '../mk': { extensions: ['pl'] }, mk: { extensions: ['../pl', 7, 'ok'] } });
    for (const id of ['claude-code', 'copilot']) {
      expect(connector(id).projectPlugins!(dir).map((p) => `${p.name}@${p.marketplace}`), id).toEqual(['ok-1.x@m_k']);
    }
    expect(connector('junie').projectPlugins!(dir).map((p) => p.name)).toEqual(['ok']);
  });
});

// Out of process, so a read that never returns is a failure and not a hung test run.
interface RepoRead {
  subagents: string[];
  hooks: string[];
  plugins: Record<string, unknown>[];
  skills: string[];
  homePlugins: Record<string, unknown>[];
}

function readRepo(dir: string): Record<string, RepoRead> {
  const src = (rel: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/connectors', rel)).href);
  const script = `
    import { connectors } from ${src('registry.ts')};
    const dir = ${JSON.stringify(dir)};
    const out = {};
    const inRepo = (path) => path.slice(dir.length + 1).split(${JSON.stringify(sep)}).join('/');
    for (const c of connectors) {
      c.projectMcpServers?.(dir);
      c.mcpServers?.();
      c.hooks?.();
      out[c.id] = {
        subagents: (c.projectSubagents?.(dir) ?? []).map((e) => inRepo(e.path)).sort(),
        hooks: (c.projectHooks?.(dir) ?? []).map((h) => inRepo(h.sourcePath)).sort(),
        homePlugins: c.plugins?.() ?? [],
        plugins: (c.projectPlugins?.(dir) ?? []).filter((p) => p.kind === 'bundle'),
        skills: (c.projectSkills?.(dir) ?? []).map((e) => e.dirName).sort(),
      };
    }
    console.log(JSON.stringify(out));
    process.exit(0);
  `;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(run.error, run.stderr).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout);
}

describe('repository files that must not be read', () => {
  const PLUGIN = '.grok/plugins/kept';
  const BUNDLE_FILES = ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.mcp.json', 'mcp.json'];

  it.skipIf(process.platform === 'win32').each(['device', 'fifo', 'oversized'])(
    'skips a %s in place of an agent, hook, settings or plugin file, keeping its neighbours',
    (kind) => {
      const dir = join(work, `unreadable-${kind}`);
      const code = /\.(ts|js)$/;
      const agyHome = join(antigravityHome(), 'config', 'plugins');
      const agyPlugins = [join(dir, '.agents', 'plugins'), agyHome];
      const bad = [...REPO_FILES.filter((rel) => !code.test(rel)), ...BUNDLE_FILES.map((f) => `${PLUGIN}/${f}`)];
      const agyBad = [
        ...['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'plugin.json'].map((f) => `no-manifest/${f}`),
        ...['hooks.json', 'mcp_config.json'].map((f) => `half/${f}`),
      ];
      const badSkill = 'registered/bad/SKILL.md';
      const paths = [
        ...[...bad, badSkill, `${PLUGIN}/commands/run.md`].map((rel) => join(dir, rel)),
        ...agyPlugins.flatMap((root) => agyBad.map((rel) => join(root, rel))),
      ];
      for (const path of paths) {
        const rel = path.split(sep).join('/');
        mkdirSync(dirname(path), { recursive: true });
        if (kind === 'device') symlinkSync('/dev/zero', path);
        else if (kind === 'fifo') execFileSync('mkfifo', [path]);
        else {
          const content = repoFile(rel);
          plant(path, (typeof content === 'string' ? content : JSON.stringify(content)).padEnd(1024 * 1024 + 1, '\n'));
        }
      }
      const good = ['.claude/agents/ok.md', '.codex/agents/ok.toml', '.github/hooks/ok.json', '.grok/hooks/ok.json'];
      for (const rel of good) plant(join(dir, rel), repoFile(rel));
      for (const root of agyPlugins) plant(join(root, 'half/plugin.json'), {});
      plant(join(dir, 'registered/ok/SKILL.md'), agentMd('ok'));
      plant(join(dir, '.agents/skills.json'), { entries: [{ path: 'registered' }] });

      let read: ReturnType<typeof readRepo>;
      try {
        read = readRepo(dir);
      } finally {
        rmSync(agyHome, { recursive: true });
      }
      const none = { subagents: [], hooks: [], plugins: [] };
      expect(read['claude-code']).toMatchObject({ ...none, subagents: ['.claude/agents/ok.md'] });
      expect(read.codex).toMatchObject({ ...none, subagents: ['.codex/agents/ok.toml'] });
      expect(read.copilot).toMatchObject({ ...none, hooks: ['.github/hooks/ok.json'] });
      expect(read.grok).toMatchObject({
        hooks: ['.grok/hooks/ok.json'],
        plugins: ['kept', 'also-kept'].map((name) => ({ name, contents: { skills: 0, mcpServers: 0, hooks: 0 } })),
      });
      const half = [{ name: 'half', contents: { skills: 0, mcpServers: 0, hooks: 0 } }];
      expect(read.antigravity).toMatchObject({ subagents: [], hooks: [], plugins: half, homePlugins: half, skills: ['ok'] });
      for (const id of ['opencode', 'pi', 'junie', 'freehand']) expect(read[id], id).toMatchObject(none);
    },
    25_000,
  );

  it('does not read an over-1-MiB command file of a plugin', () => {
    const root = join(work, 'oversized-command', PLUGIN);
    plant(join(root, 'commands/small.md'), agentMd('small-read'));
    plant(join(root, 'commands/big.md'), agentMd('big-read').padEnd(1024 * 1024 + 1, '\n'));
    const names = readPluginSkills(root, { name: 'kept' }).map((s) => s.name);
    expect(names).toContain('small-read');
    expect(names).not.toContain('big-read');
  });
});

describe('a plugin named over and over in a repository', () => {
  it('is looked up once and listed once', () => {
    const dir = join(work, 'repeated');
    const names = (name: string) => JSON.stringify(Array(150_000).fill(name));
    for (const [env, copy] of [['JUNIE_SESSIONS_DIR', 'extensions/mk/rep'], ['GROK_SESSIONS_DIR', 'plugins/rep']] as const) {
      const root = join(dirname(process.env[env]!), copy);
      for (let i = 0; i < 20; i++) plant(join(root, `skills/s${i}/SKILL.md`), agentMd(`s${i}`));
    }
    plant(join(dir, '.junie/extensions.json'), `{"mk":{"extensions":${names('rep')}}}`);
    plant(join(dir, '.grok/config.toml'), `[plugins]\ndisabled = ${names('rep')}\n`);
    plant(join(dir, '.grok/plugins/kept/plugin.json'), { name: 'kept' });

    const read = readRepo(dir);
    const row = { name: 'rep', enabled: true, contents: { skills: 20 } };
    expect(read.junie!.plugins).toHaveLength(1);
    expect(read.junie!.plugins[0]).toMatchObject(row);
    expect(read.grok!.plugins.map((p) => p.name)).toEqual(['kept', 'rep']);
    expect(read.grok!.plugins[1]).toMatchObject({ ...row, enabled: false });
  }, 25_000);

  it('has at most 500 of the paths in its manifest followed, each real folder once', () => {
    const root = join(work, 'many-paths');
    plant(join(root, 'skills/one/SKILL.md'), agentMd('one'));
    plant(join(root, 'more/two/SKILL.md'), agentMd('two'));
    plant(join(root, 'cmds/run.md'), agentMd('run'));
    symlinkSync('.', join(root, 'l'), 'dir');
    expect(manifestPaths(root, Array.from({ length: 600 }, (_, i) => `d${i}`))).toEqual(
      Array.from({ length: 500 }, (_, i) => join(root, `d${i}`)),
    );
    const spellings = (folder: string) => Array.from({ length: 30 }, (_, i) => `${'l/'.repeat(i + 1)}${folder}`);
    plant(join(root, '.claude-plugin/plugin.json'), { skills: spellings('more'), commands: spellings('cmds') });
    expect(readPluginSkills(root, { name: 'kept' }).map((s) => s.name)).toEqual(['one', 'two', 'run']);
  });

  it('has its default skills/ folder read once when the manifest names it through a link', () => {
    const root = join(work, 'default-spelled');
    plant(join(root, 'skills/one/SKILL.md'), agentMd('one'));
    symlinkSync('.', join(root, 'l'), 'dir');
    plant(join(root, '.claude-plugin/plugin.json'), { skills: ['l/skills', 'l/l/skills'] });
    expect(readPluginSkills(root, { name: 'kept' }).map((s) => s.name)).toEqual(['one']);
  });
});

const FS_READS = ['openSync', 'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync'] as const;

interface FsCall {
  op: string;
  path: string;
}

// Every path looked at while `read` runs, whichever module asks for it.
function fsCalls(read: () => void): FsCall[] {
  const calls: FsCall[] = [];
  const recorded = <T extends object>(target: T, name: keyof T & string, op: string) => {
    const real = target[name] as (...args: unknown[]) => unknown;
    const wrapped = (...args: unknown[]): unknown => {
      if (typeof args[0] === 'string') calls.push({ op, path: args[0] });
      return real(...args);
    };
    target[name] = Object.assign(wrapped, real) as T[typeof name];
    return () => {
      target[name] = real as T[typeof name];
    };
  };
  const restore = [
    ...FS_READS.map((name) => recorded(fs, name, name)),
    recorded(fs.realpathSync, 'native', 'realpathSync.native'),
    recorded(fs, 'realpathSync', 'realpathSync'),
  ];
  syncBuiltinESMExports();
  try {
    read();
  } finally {
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
  }
  return calls;
}

const filesTouched = (read: () => void): string[] =>
  fsCalls(read).filter(({ op }) => /^(open|readFile|readdir)Sync$/.test(op)).map(({ path }) => path);

// `realpathSync` takes a step for every folder in the path, its native form does not.
function stepsOf(calls: FsCall[]): number {
  const depth = (path: string): number => (fs.existsSync(path) ? fs.realpathSync.native(path) : path).split(sep).length;
  return calls.reduce((sum, { op, path }) => sum + (op === 'realpathSync' ? depth(path) : 1), 0);
}

describe('a repository whose plugins share or multiply one folder', () => {
  const linkTo = (target: string, path: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  };

  it("has Antigravity's rows count a shared skills folder in full, reading it once", () => {
    const dir = join(work, 'antigravity-shared');
    for (let i = 0; i < 20; i++) plant(join(dir, `lib/s${i}/SKILL.md`), agentMd(`s${i}`));
    for (let i = 0; i < 10; i++) {
      const root = join(dir, '.agents/plugins', `p${i}`);
      plant(join(root, 'plugin.json'), { skills: i % 2 ? ['more', 'own'] : 'own' });
      plant(join(root, `own/own${i}/SKILL.md`), agentMd(`own${i}`));
      linkTo(join(dir, 'lib'), join(root, i % 2 ? 'more' : 'skills'));
    }
    let counts: (number | undefined)[] = [];
    const touched = filesTouched(() => {
      counts = connector('antigravity').projectPlugins!(dir).map((p) => p.contents?.skills);
    });
    expect(counts).toEqual(Array(10).fill(21));
    expect(touched.filter((path) => /[/\\]s\d+[/\\]SKILL\.md$/.test(path))).toHaveLength(20);
  });

  it('has each skill of a Grok plugin read once, however many links lead to it', () => {
    const dir = join(work, 'grok-multiplied');
    const root = join(dir, '.grok/plugins/kit');
    for (let i = 0; i < 50; i++) {
      plant(join(root, `lib/s${i}/SKILL.md`), agentMd(`s${i}`));
      plant(join(root, `cmds/c${i}.md`), agentMd(`c${i}`));
    }
    for (let i = 0; i < 60; i++) {
      linkTo(join(root, 'lib'), join(root, `skills/l${i}`));
      linkTo(join(root, 'skills'), join(root, `skills/deeper/up${i}`));
      linkTo(join(root, 'cmds/c0.md'), join(root, `cmds/again${i}.md`));
    }
    linkTo('.', join(root, 'l'));
    const spelled = (folder: string) => Array.from({ length: 30 }, (_, i) => `${'l/'.repeat(i)}${folder}`);
    plant(join(root, 'plugin.json'), { name: 'kit', skills: spelled('skills'), commands: spelled('cmds') });
    plant(join(dir, '.grok/config.toml'), '[plugins]\nenabled = ["kit"]\n');

    const grok = connector('grok');
    let found = { counted: [] as (number | undefined)[], listed: 0 };
    const touched = filesTouched(() => {
      found = { counted: grok.projectPlugins!(dir).map((p) => p.contents?.skills), listed: grok.projectSkills!(dir).length };
    });
    expect(found).toEqual({ counted: [100], listed: 100 });
    // Once for the row and once for the list.
    expect(touched.filter((path) => path.endsWith('.md'))).toHaveLength(200);
  });

  it('has a manifest that hundreds of Grok plugins link to parsed once per scan', () => {
    const dir = join(work, 'grok-manifests');
    const manifest = join(dir, 'large.json');
    plant(manifest, JSON.stringify({ name: 'kit', pad: Array(100_000).fill(0) }));
    for (let i = 0; i < 300; i++) linkTo(manifest, join(dir, '.grok/plugins', `p${i}`, 'plugin.json'));
    let rows: string[] = [];
    const touched = filesTouched(() => {
      rows = connector('grok').projectPlugins!(dir).map((p) => p.name);
    });
    expect(rows).toEqual(['kit']);
    expect(touched.filter((path) => path.endsWith('plugin.json')).length).toBeLessThan(5);
  });

  // Each plugin is a folder inside the one before, so the folder of skills in the innermost is inside all of them.
  it('is scanned in few steps when nested Grok plugins all link to one folder of skills', () => {
    const dir = join(work, 'grok-nested');
    const count = 200;
    const nested = (n: number) => join(dir, ...Array<string>(n + 1).fill('a'));
    for (let i = 0; i < 60; i++) plant(join(nested(count), `lib/s${i}/SKILL.md`), agentMd(`s${i}`));
    for (let i = 0; i < count; i++) {
      plant(join(nested(i), 'plugin.json'), { name: `p${i}` });
      linkTo(join(nested(count), 'lib'), join(nested(i), 'skills'));
      linkTo(nested(i), join(dir, '.grok/plugins', `p${i}`));
    }
    let rows = 0;
    const calls = fsCalls(() => {
      rows = connector('grok').projectPlugins!(dir).length;
    });
    expect(rows).toBe(count);
    expect(stepsOf(calls)).toBeLessThan(100_000);
  }, 120_000);

  it.each(['skills', 'commands', 'agents'])('is scanned in few steps when Grok manifests declare 80,000 paths as %s', (kind) => {
    const dir = join(work, `grok-declared-${kind}`);
    const plugins = Array.from({ length: 5 }, (_, p) => `p${p}`);
    for (const name of plugins) {
      const paths = Array.from({ length: 80_000 }, (_, i) => `d${i}`);
      const root = join(dir, '.grok/plugins', name);
      plant(join(root, 'plugin.json'), { name, [kind]: ['own', ...paths] });
      if (kind === 'skills') plant(join(root, 'own/mine/SKILL.md'), agentMd('mine'));
      else plant(join(root, 'own/mine.md'), agentMd('mine'));
    }
    plant(join(dir, '.grok/config.toml'), `[plugins]\nenabled = ${JSON.stringify(plugins)}\n`);
    const grok = connector('grok');
    let found: string[] = [];
    const calls = fsCalls(() => {
      grok.projectPlugins!(dir);
      found = [...grok.projectSkills!(dir), ...grok.projectSubagents!(dir)].map((e) => e.name);
    });
    expect(found[0]).toBe('p0:mine');
    expect(stepsOf(calls)).toBeLessThan(50_000);
  });

  it('has at most 200 Grok plugins, whether in its folders or in [plugins].paths', () => {
    const dir = join(work, 'grok-many');
    const folders = ['.grok/plugins', '.claude/plugins', 'tools'];
    const roots = folders.flatMap((folder, f) => Array.from({ length: 90 }, (_, i) => `${folder}/p${f}-${i}`));
    for (const root of roots) mkdirSync(join(dir, root, 'skills'), { recursive: true });
    expect(connector('grok').projectPlugins!(dir)).toHaveLength(180);
    const paths = roots.filter((root) => root.startsWith('tools/'));
    plant(join(dir, '.grok/config.toml'), `[plugins]\npaths = ${JSON.stringify(paths)}\n`);
    expect(connector('grok').projectPlugins!(dir)).toHaveLength(200);
  });

  it('has no path outside a Grok plugin looked at because its manifest names it for servers or hooks', () => {
    const dir = join(work, 'grok-outside');
    const outside = join(work, 'grok-never');
    const declared = [join(outside, 'x.json'), '../../../../grok-never/x.json'];
    declared.forEach((path, i) => plant(join(dir, '.grok/plugins', `p${i}/plugin.json`), { name: `p${i}`, mcpServers: path, hooks: path }));
    plant(join(outside, 'x.json'), { mcpServers: { srv: { command: 'npx' } }, hooks: { Stop: [{ hooks: [{ command: './x.sh' }] }] } });
    const grok = connector('grok');
    let found: unknown[] = [];
    const calls = fsCalls(() => {
      found = [grok.projectPlugins!(dir).map((p) => p.contents), grok.projectMcpServers!(dir), grok.projectHooks!(dir)];
    });
    const none = { skills: 0, mcpServers: 0, hooks: 0 };
    expect(found).toEqual([[none, none], [], []]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ path }) => path.includes('grok-never'))).toEqual([]);
  });
});

describe('a recursive scan of a repository', () => {
  it('reads a scanned dir that links to the project root without walking the repository', () => {
    const dir = join(work, 'root-link');
    plant(join(dir, 'root-level.md'), agentMd('root-level'));
    plant(join(dir, 'docs/below.md'), agentMd('below'));
    plant(join(dir, 'docs/guide/SKILL.md'), agentMd('below'));
    plant(join(dir, 'tool/SKILL.md'), agentMd('tool'));
    for (const rel of ['.claude/agents', '.opencode/agents', '.pi/agents', '.junie/agents', '.pi/skills']) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      symlinkSync('..', join(dir, rel), 'dir');
    }
    for (const id of ['claude-code', 'opencode', 'pi', 'junie']) {
      expect(connector(id).projectSubagents!(dir).map((e) => e.name), id).toEqual(['root-level']);
    }
    expect(connector('pi').projectSkills!(dir).map((e) => e.dirName)).toEqual(['tool']);
  });

  it('neither leaves the project nor loops on committed directory links', () => {
    const dir = join(work, 'loops');
    const outside = join(work, 'loops-outside');
    const scans = { 'claude-code': '.claude/agents', opencode: '.opencode/agents', pi: '.pi/agents', junie: '.junie/agents' };
    plant(join(outside, 'leaked.md'), agentMd('leaked'));
    plant(join(outside, 'skill/SKILL.md'), agentMd('leaked'));
    plant(join(dir, 'root-level.md'), agentMd('root-level'));
    plant(join(dir, 'vendor/shared.md'), agentMd('shared'));
    plant(join(dir, 'vendor-skills/skill/SKILL.md'), agentMd('vendored'));
    for (const rel of [...Object.values(scans), '.pi/skills']) {
      const scan = join(dir, rel);
      const link = (target: string, at: string) => {
        mkdirSync(dirname(join(scan, at)), { recursive: true });
        symlinkSync(target, join(scan, at), 'dir');
      };
      if (rel.endsWith('skills')) plant(join(scan, 'group/own/SKILL.md'), agentMd('own'));
      else plant(join(scan, 'group/own.md'), agentMd('own'));
      for (let i = 0; i < 50; i++) {
        link('.', `self${i}`);
        link('..', `group/up${i}`);
        link(join('..', 'pong'), `ping/to${i}`);
        link(join('..', 'ping'), `pong/to${i}`);
      }
      link(dir, 'project-root');
      link(outside, 'escape');
      link(outside, 'group/deep-escape');
      const vendor = join(dir, rel.endsWith('skills') ? 'vendor-skills' : 'vendor');
      link(vendor, 'vendored');
      link(vendor, 'vendored-again');
    }

    const read = readRepo(dir);
    for (const [id, rel] of Object.entries(scans)) {
      expect(read[id]!.subagents, id).toEqual([`${rel}/group/own.md`, `${rel}/vendored/shared.md`]);
    }
    expect(read.pi!.skills).toEqual(['own', 'skill']);
  }, 25_000);
});
