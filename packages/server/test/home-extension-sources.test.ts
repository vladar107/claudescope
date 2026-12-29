import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectors } from '../src/connectors/registry.js';
import type { AgentConnector, HookEntry, McpServerEntry, PluginEntry, SkillEntry, SubagentEntry } from '../src/connectors/types.js';
import { connectorsWithoutMcpInvocationSignal } from '../src/data/agents/capabilities.js';
import { collectExtensions } from '../src/data/extensions/config.js';
import { SANDBOXED_SOURCE_ENV } from './sandbox-env.js';

const HOME_ENV = ['HOME', 'USERPROFILE'];

let work: string;
let home: string;
let repo: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-home-sources-')));
  home = join(work, 'home');
  repo = join(work, 'repo');
  saved = Object.fromEntries([...Object.keys(SANDBOXED_SOURCE_ENV), ...HOME_ENV].map((k) => [k, process.env[k]]));
  for (const [name, path] of Object.entries(SANDBOXED_SOURCE_ENV)) process.env[name] = join(home, path);
  for (const name of HOME_ENV) process.env[name] = home;
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(work, { recursive: true, force: true });
});

function connector(id: string): AgentConnector {
  const c = connectors.find((x) => x.id === id);
  if (!c) throw new Error(`no connector ${id}`);
  return c;
}

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

const skill = (dir: string, name: string): void => write(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`);

const names = (list: { name: string }[]): string[] => list.map((e) => e.name).sort();

function named<T extends { name: string }>(list: T[], name: string): T {
  const found = list.filter((e) => e.name === name);
  expect(found, `entries named ${name}`).toHaveLength(1);
  return found[0]!;
}

describe('~/.agents/skills', () => {
  it.each([
    ['copilot', '.copilot/skills'],
    ['grok', '.grok/skills'],
    ['junie', '.junie/skills'],
    ['antigravity', '.gemini/config/skills'],
  ])('is listed by %s as shared, beside its own user skills', (id, own) => {
    skill(join(home, own, 'mine'), 'mine');
    skill(join(home, '.agents', 'skills', 'common'), 'common');
    const origins = connector(id).skills!().map((s) => [s.name, s.origin]);
    expect(origins.sort()).toEqual([['common', 'shared'], ['mine', 'user']]);
  });
});

describe('opencode MCP servers', () => {
  const places: [string, () => string, () => McpServerEntry[]][] = [
    ['the home config', () => join(home, '.config', 'opencode'), () => connector('opencode').mcpServers!()],
    ['a repository', () => repo, () => connector('opencode').projectMcpServers!(repo)],
  ];
  const local = (command: string, extra: object = {}) => ({ type: 'local', command: [command], ...extra });
  const V2_TIMEOUT = { startup: 1000, catalog: 2000, execution: 3000 };

  describe.each(places)('in %s', (_place, dir, read) => {
    const servers = (mcp: object): McpServerEntry[] => {
      write(join(dir(), 'opencode.json'), { mcp });
      return read();
    };

    it('reads a V2 file without taking `servers` or `timeout` for a server', () => {
      const list = servers({ timeout: V2_TIMEOUT, servers: { on: local('a'), off: local('b', { disabled: true }) } });
      expect(names(list)).toEqual(['off', 'on']);
      expect(named(list, 'on').enabled).toBeUndefined();
      expect(named(list, 'off').enabled).toBe(false);
    });

    it('merges both formats in one file, the V2 entry winning a clash', () => {
      const list = servers({
        old: local('v1', { enabled: false }),
        both: local('v1'),
        timeout: V2_TIMEOUT,
        servers: { new: local('v2'), both: local('v2') },
      });
      expect(names(list)).toEqual(['both', 'new', 'old']);
      expect(named(list, 'both').command).toBe('v2');
      expect(named(list, 'old').enabled).toBe(false);
    });

    it('keeps V1 servers that are really named `servers` and `timeout`', () => {
      const list = servers({ servers: local('a'), timeout: { command: ['b'], enabled: false }, other: local('c') });
      expect(names(list)).toEqual(['other', 'servers', 'timeout']);
      expect(named(list, 'servers').command).toBe('a');
      expect(named(list, 'timeout')).toMatchObject({ command: 'b', enabled: false });
    });

    it('still sees a V2 map whose servers are named `type` and `enabled`', () => {
      const list = servers({ servers: { type: local('a'), enabled: local('b') } });
      expect(names(list)).toEqual(['enabled', 'type']);
    });
  });
});

describe('opencode plugins', () => {
  it('reads every V1 and V2 element shape and never the options', () => {
    write(join(home, '.config', 'opencode', 'opencode.jsonc'), `{
      // both formats in one file
      "plugin": ["plain@1.0.0", ["@scope/paired@2.0.0", { "note": "hush-v1" }], [], null],
      "plugins": ["bare", { "package": "wrapped@3.0.0", "options": { "note": "hush-v2" } }, { "options": { "note": "hush-v3" } }],
    }`);
    const list = connector('opencode').plugins!();
    expect(list.map((p) => [p.name, p.version]).sort()).toEqual([
      ['@scope/paired@2.0.0', '2.0.0'],
      ['bare', undefined],
      ['plain@1.0.0', '1.0.0'],
      ['wrapped@3.0.0', '3.0.0'],
    ]);
    expect(JSON.stringify(list)).not.toContain('hush');
  });
});

describe('pi MCP servers', () => {
  const places: [string, () => string, () => McpServerEntry[]][] = [
    ['~/.pi/agent/mcp.json', () => join(home, '.pi', 'agent', 'mcp.json'), () => connector('pi').mcpServers!()],
    ['a repository .pi/mcp.json', () => join(repo, '.pi', 'mcp.json'), () => connector('pi').projectMcpServers!(repo)],
  ];

  it.each(places)('come from %s, without entries that only override another server', (_place, path, read) => {
    write(path(), {
      mcpServers: {
        stdio: { command: 'npx', args: ['srv'] },
        remote: { url: 'https://api.test/mcp', enabled: false },
        typed: { type: 'http' },
        'only-off': { enabled: false },
        'only-env': { env: { A: 'b' }, args: ['x'] },
      },
    });
    const list = read();
    expect(names(list)).toEqual(['remote', 'stdio', 'typed']);
    expect(named(list, 'remote').enabled).toBe(false);
    expect(named(list, 'stdio').enabled).toBeUndefined();
  });

  it('carry no invocation signal', () => {
    expect(connectorsWithoutMcpInvocationSignal()).toContain('pi');
  });
});

describe('Grok in-repo MCP files of other agents', () => {
  const FILES = ['.cursor/mcp.json', '.grok/config.toml', '.mcp.json'];

  it.each([
    ['no switch', '', FILES],
    ['both switches on', '[compat.claude]\nmcps = true\n[compat.cursor]\nmcps = true\n', FILES],
    ['Claude off', '[compat.claude]\nmcps = false\n', ['.cursor/mcp.json', '.grok/config.toml']],
    ['Cursor off', '[compat.cursor]\nmcps = false\n', ['.grok/config.toml', '.mcp.json']],
    ['another Claude switch off', '[compat.claude]\nskills = false\n', FILES],
  ])('with %s', (_case, config, expected) => {
    write(join(home, '.grok', 'config.toml'), config);
    // The switch counts in the home config only.
    write(join(repo, '.grok/config.toml'), '[compat.claude]\nmcps = false\n[mcp_servers.srv]\ncommand = "npx"\n');
    for (const file of ['.mcp.json', '.cursor/mcp.json']) write(join(repo, file), { mcpServers: { srv: { command: 'npx' } } });
    const sources = connector('grok').projectMcpServers!(repo).map((s) => s.sourcePath);
    expect(sources.sort()).toEqual(expected.map((f) => join(repo, f)));
  });
});

describe("Claude Code's user servers in Grok", () => {
  const claudeJson = () => join(home, '.claude.json');
  const grokConfig = (toml: string): void => write(join(home, '.grok', 'config.toml'), toml);

  beforeEach(() => {
    write(claudeJson(), {
      mcpServers: { fromClaude: { command: 'npx' }, both: { command: 'claude-side' } },
      projects: { [repo]: { mcpServers: { scoped: { command: 'npx' } } } },
      oauthAccount: { emailAddress: 'someone@x.test' },
    });
  });

  it('are the top-level ones only, and config.toml wins a clash', () => {
    grokConfig('[mcp_servers.both]\ncommand = "grok-side"\n');
    const list = connector('grok').mcpServers!();
    expect(names(list)).toEqual(['both', 'fromClaude']);
    expect(named(list, 'both')).toMatchObject({ command: 'grok-side', sourcePath: join(home, '.grok', 'config.toml') });
    expect(named(list, 'fromClaude')).toMatchObject({ scope: 'user', sourcePath: claudeJson() });
    expect(JSON.stringify(list)).not.toMatch(/scoped|someone/);
  });

  it.each([
    ['[compat.claude]\nmcps = false\n', []],
    ['[compat.claude]\nskills = false\n[compat.cursor]\nmcps = false\n', ['both', 'fromClaude']],
    ['= not toml', ['both', 'fromClaude']],
  ])('follow the switch in %j', (toml, expected) => {
    grokConfig(toml);
    expect(names(connector('grok').mcpServers!())).toEqual(expected);
  });

  it.each([
    ['names of every source', 'disabled_mcp_servers = ["own", "fromClaude", "fromPlugin", "gone"]\n', ['fromClaude', 'fromPlugin', 'own']],
    ['a string instead of an array', 'disabled_mcp_servers = "fromClaude"\n', []],
    ['no such key', '', []],
  ])('are off, like any other server, when disabled_mcp_servers holds their name: %s', (_case, toml, off) => {
    grokConfig(`${toml}[mcp_servers.own]\ncommand = "npx"\n[mcp_servers.ownKept]\ncommand = "npx"\n[plugins]\nenabled = ["p"]\n`);
    write(join(home, '.grok', 'plugins', 'p', '.mcp.json'), {
      mcpServers: { fromPlugin: { command: 'npx' }, pluginKept: { command: 'npx' } },
    });
    const list = connector('grok').mcpServers!();
    expect(names(list)).toEqual(['both', 'fromClaude', 'fromPlugin', 'own', 'ownKept', 'pluginKept']);
    expect(names(list.filter((s) => s.enabled === false))).toEqual(off);
    expect(names(list.filter((s) => !('enabled' in s)))).toEqual(names(list).filter((n) => !off.includes(n)));
  });

  it('do not make Grok appear where it is not installed', () => {
    const agents = () => collectExtensions().agents.map((a) => a.connectorId);
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    expect(agents()).toEqual(['claude-code']);
    mkdirSync(join(home, '.grok'), { recursive: true });
    expect(agents().sort()).toEqual(['claude-code', 'grok']);
  });
});

describe("Cursor's user servers in Grok", () => {
  const grokConfig = (toml: string): void => write(join(home, '.grok', 'config.toml'), toml);
  const cursorJson = () => join(home, '.cursor', 'mcp.json');
  const origins = () => connector('grok').mcpServers!().map((s) => [s.name, s.command, s.enabled]).sort();
  const servers = (command: string, list: string[]) => Object.fromEntries(list.map((name) => [name, { command }]));

  beforeEach(() => {
    write(join(home, '.claude.json'), { mcpServers: servers('claude', ['inAll', 'inClaude']) });
    write(cursorJson(), `{
      // Cursor accepts comments
      "mcpServers": { "inAll": { "command": "cursor" }, "inClaude": { "command": "cursor" }, "inCursor": { "command": "cursor", }, },
    }`);
  });

  it.each([
    ['config.toml, then Claude Code, then Cursor', '', [['inAll', 'grok'], ['inClaude', 'claude'], ['inCursor', 'cursor']]],
    ['Cursor, once Claude Code is off', '[compat.claude]\nmcps = false\n', [['inAll', 'grok'], ['inClaude', 'cursor'], ['inCursor', 'cursor']]],
    ['Claude Code, once Cursor is off', '[compat.cursor]\nmcps = false\n', [['inAll', 'grok'], ['inClaude', 'claude']]],
    ['Cursor with another switch off', '[compat.cursor]\nskills = false\n', [['inAll', 'grok'], ['inClaude', 'claude'], ['inCursor', 'cursor']]],
  ])('go by name to %s', (_case, toml, expected) => {
    grokConfig(`${toml}[mcp_servers.inAll]\ncommand = "grok"\n`);
    expect(origins()).toEqual(expected.map((row) => [...row, undefined]));
  });

  it('are user servers of their own file, off when disabled_mcp_servers names them', () => {
    grokConfig('disabled_mcp_servers = ["inCursor"]\n');
    expect(named(connector('grok').mcpServers!(), 'inCursor')).toMatchObject({ scope: 'user', sourcePath: cursorJson(), enabled: false });
  });

  it('are not read without ~/.grok', () => {
    expect(connector('grok').mcpServers!()).toEqual([]);
    expect(collectExtensions().agents.map((a) => a.connectorId)).not.toContain('grok');
  });

  it.each([
    ['some of them load', ''],
    ['each lost its name to another source', '[mcp_servers.inCursor]\ncommand = "grok"\n[mcp_servers.inAll]\ncommand = "grok"\n'],
  ])('are no project servers of an indexed home directory, when %s', (_case, toml) => {
    grokConfig(toml);
    write(join(repo, '.cursor', 'mcp.json'), { mcpServers: servers('repo', ['inRepo']) });
    const projects = [home, repo].map((cwd) => ({ id: basename(cwd), cwd, displayName: basename(cwd) }));
    const grok = collectExtensions(projects).agents.find((a) => a.connectorId === 'grok')!;
    expect(grok.mcpServers!.filter((s) => s.scope === 'project').map((s) => [s.name, s.projectRef?.id])).toEqual([['inRepo', 'repo']]);
  });
});

describe('Grok plugin switches', () => {
  const inHome = () => join(home, '.grok', 'plugins', 'dir-name');
  const inPaths = () => join(home, '.grok', 'extra', 'dir-name');
  const id = (scope: string, root: string): string =>
    `${scope}/${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 8)}/kit`;

  function bundle(root: string, manifest = 'plugin.json'): void {
    write(join(root, manifest), { name: 'kit' });
    write(join(root, '.mcp.json'), { mcpServers: { srv: { command: 'npx' } } });
    write(join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: './stop.sh' }] }] } });
  }

  function isOn(root: string, lists: { enabled?: string[]; disabled?: string[]; paths?: string[] }): boolean {
    const toml = Object.entries(lists).map(([key, list]) => `${key} = ${JSON.stringify(list)}\n`);
    write(join(home, '.grok', 'config.toml'), `[plugins]\n${toml.join('')}`);
    const grok = connector('grok');
    const [plugins, servers, hooks] = [grok.plugins!(), grok.mcpServers!(), grok.hooks!()];
    expect(plugins).toEqual([expect.objectContaining({ sourcePath: root, contents: { skills: 0, mcpServers: 1, hooks: 1 } })]);
    const states = [...plugins, ...servers, ...hooks].map((e) => e.enabled);
    expect(states).toHaveLength(3);
    expect(new Set(states).size, 'the plugin, its server and its hook agree').toBe(1);
    return states[0] !== false;
  }

  it.each<[string, () => Parameters<typeof isOn>[1], boolean]>([
    ['no list', () => ({}), false],
    ['its name enabled', () => ({ enabled: ['kit'] }), true],
    ['its ID enabled', () => ({ enabled: [id('user', inHome())] }), true],
    ['its ID of the other scope enabled', () => ({ enabled: [id('config', inHome())] }), false],
    ['its directory name enabled', () => ({ enabled: ['dir-name'] }), false],
    ['its name in another case enabled', () => ({ enabled: ['Kit'] }), false],
    ['its name in both lists', () => ({ enabled: ['kit'], disabled: ['kit'] }), false],
    ['its name enabled and its ID disabled', () => ({ enabled: ['kit'], disabled: [id('user', inHome())] }), false],
    ['its ID enabled and its name disabled', () => ({ enabled: [id('user', inHome())], disabled: ['kit'] }), false],
    ['its folder in paths too', () => ({ paths: [inHome()] }), false],
    ['its folder in paths too, and its user ID enabled', () => ({ paths: [inHome()], enabled: [id('user', inHome())] }), true],
  ])('a plugin in ~/.grok/plugins with %s', (_case, lists, on) => {
    bundle(inHome());
    expect(isOn(inHome(), lists())).toBe(on);
  });

  it.each<[string, () => Parameters<typeof isOn>[1], boolean]>([
    ['no other list', () => ({}), true],
    ['its name disabled', () => ({ disabled: ['kit'] }), false],
    ['its ID disabled', () => ({ disabled: [id('config', inPaths())] }), false],
    ['its ID of the other scope disabled', () => ({ disabled: [id('user', inPaths())] }), true],
    ['its name in both lists', () => ({ enabled: ['kit'], disabled: ['kit'] }), false],
  ])('a plugin from [plugins].paths with %s', (_case, lists, on) => {
    bundle(inPaths());
    expect(isOn(inPaths(), { paths: [inPaths()], ...lists() })).toBe(on);
  });

  it('takes the name from the first manifest that exists, else from the directory', () => {
    const manifests = ['plugin.json', '.grok-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];
    const root = (n: number) => join(home, '.grok', 'plugins', `p${n}`);
    manifests.forEach((_, first) => {
      manifests.slice(first).forEach((m, i) => write(join(root(first), m), { name: i === 0 ? `first-${first}` : 'later' }));
    });
    mkdirSync(join(root(4), 'skills'), { recursive: true });
    const enabledBy = (list: string[]): string[] => {
      write(join(home, '.grok', 'config.toml'), `[plugins]\nenabled = ${JSON.stringify(list)}\n`);
      return connector('grok').plugins!().filter((p) => p.enabled !== false).map((p) => basename(p.sourcePath)).sort();
    };
    expect(enabledBy(['later', 'p0', 'p1', 'p2', 'p3'])).toEqual([]);
    expect(enabledBy(['first-0', 'first-1', 'first-2', 'first-3', 'p4'])).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    expect(names(connector('grok').plugins!())).toEqual(['first-0', 'first-1', 'first-2', 'first-3', 'p4']);
  });
});

const grokConfigIn = (dir: string, lists: Record<string, string[]>): void => {
  const toml = Object.entries(lists).map(([key, list]) => `${key} = ${JSON.stringify(list)}\n`);
  write(join(dir, '.grok', 'config.toml'), `[plugins]\n${toml.join('')}`);
};

const grokPluginId = (scope: string, root: string, name: string): string =>
  `${scope}/${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 8)}/${name}`;

// A server and a hook, and a manifest only when it is given.
function grokPlugin(root: string, manifest?: object): void {
  if (manifest) write(join(root, 'plugin.json'), manifest);
  write(join(root, '.mcp.json'), { mcpServers: { srv: { command: 'npx' } } });
  write(join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: './stop.sh' }] }] } });
}

type GrokRow = [name: string, root: string, on: boolean];

// Every plugin here brings one server and one hook, which must carry its name and its state.
function grokRows(plugins: PluginEntry[], servers: McpServerEntry[], hooks: HookEntry[]): GrokRow[] {
  const states = (list: { plugin?: { name: string }; enabled?: boolean }[]) =>
    list.map((e) => [e.plugin?.name, e.enabled !== false]);
  expect(states(servers)).toEqual(plugins.map((p) => [p.name, p.enabled !== false]));
  expect(states(hooks)).toEqual(states(servers));
  return plugins.map((p) => [p.name, p.sourcePath, p.enabled !== false]);
}

describe('Grok plugins of the home directory', () => {
  const grokDir = () => join(home, '.grok');
  const installed = (...rel: string[]) => join(grokDir(), 'installed-plugins', ...rel);
  const rows = (): GrokRow[] => {
    const grok = connector('grok');
    return grokRows(grok.plugins!(), grok.mcpServers!(), grok.hooks!());
  };
  const registry = (repos: object): void => write(installed('registry.json'), { version: 1, repos });

  it('are the installed ones that the registry names, off until a list enables them', () => {
    const second = installed('b', 'plugins', 'second');
    grokPlugin(installed('a'), { name: 'first' });
    grokPlugin(second, { name: 'second' });
    grokPlugin(installed('b', 'plugins', 'third'), { name: 'third' });
    grokPlugin(installed('b', 'plugins', 'unnamed'), { name: 'unnamed' });
    grokPlugin(installed('stray'), { name: 'stray' });
    registry({
      b: { path: installed('b'), plugins: { second: { subdir: 'plugins/second' }, third: { subdir: 'plugins/third' } } },
      a: { path: installed('a'), plugins: { first: { version: '1.0.0' } } },
      relative: { path: 'stray', plugins: { stray: {} } },
      broken: null,
    });
    const listed = (on: string[]): GrokRow[] => [
      ['first', installed('a'), on.includes('first')],
      ['second', second, on.includes('second')],
      ['third', installed('b', 'plugins', 'third'), on.includes('third')],
    ];
    expect(rows()).toEqual(listed([]));
    grokConfigIn(home, {
      enabled: ['first', grokPluginId('user', second, 'second'), 'third'],
      disabled: [grokPluginId('user', installed('b', 'plugins', 'third'), 'third')],
    });
    expect(rows()).toEqual(listed(['first', 'second']));
  });

  it.each(['{ bad', '[]', '{"repos":[7,null]}', '{"repos":{"a":{"path":7,"plugins":[]}}}'])('survive the registry %s', (content) => {
    grokPlugin(join(grokDir(), 'plugins', 'own'));
    write(installed('registry.json'), content);
    expect(names(connector('grok').plugins!())).toEqual(['own']);
  });

  it.each<[string, () => string, () => string, boolean | undefined]>([
    ['~/', () => '~/code/kit', () => join(home, 'code', 'kit'), true],
    ['$HOME/', () => '$HOME/code/kit', () => join(home, 'code', 'kit'), true],
    ['${HOME}/', () => '${HOME}/code/kit', () => join(home, 'code', 'kit'), true],
    ['an absolute path in the home directory', () => join(home, 'code', 'kit'), () => join(home, 'code', 'kit'), true],
    ['a link from elsewhere into the home directory', () => join(work, 'alias'), () => join(work, 'alias'), true],
    ['an absolute path outside', () => join(work, 'outside', 'kit'), () => join(work, 'outside', 'kit'), false],
    ['a link that leads outside', () => '~/leaves', () => join(home, 'leaves'), false],
    ['a path relative to the home or to ~/.grok', () => 'code/kit', () => '', undefined],
    ['another variable', () => '$CLAUDE_PROJECTS_DIR/kit', () => '', undefined],
    ['a variable that only starts with HOME', () => '$HOMES/code/kit', () => '', undefined],
  ])('from [plugins].paths, given as %s', (_case, path, root, on) => {
    for (const dir of [join(home, 'code'), join(grokDir(), 'code'), join(home, '.claude', 'projects'), join(work, 'outside')]) {
      grokPlugin(join(dir, 'kit'));
    }
    symlinkSync(join(work, 'outside', 'kit'), join(home, 'leaves'), 'dir');
    symlinkSync(join(home, 'code', 'kit'), join(work, 'alias'), 'dir');
    grokConfigIn(home, { paths: [path()] });
    const name = basename(root());
    expect(rows()).toEqual(on === undefined ? [] : [[name, root(), on]]);
    if (on !== false) return;
    grokConfigIn(home, { paths: [path()], enabled: [name] });
    expect(rows(), 'no list turns it on').toEqual([[name, root(), false]]);
  });

  it('from [plugins].paths are on when the home directory itself is reached through a link', () => {
    grokPlugin(join(home, 'code', 'kit'));
    symlinkSync(home, join(work, 'home-link'), 'dir');
    for (const name of HOME_ENV) process.env[name] = join(work, 'home-link');
    grokConfigIn(home, { paths: ['~/code/kit', join(home, 'code', 'kit')] });
    expect(rows()).toEqual([['kit', join(work, 'home-link', 'code', 'kit'), true]]);
  });

  it('are only directories that hold something Grok loads, wherever they are', () => {
    const contents = ['skills/s/SKILL.md', 'commands/c.md', 'agents/a.md', 'hooks/hooks.json', '.mcp.json', '.lsp.json'];
    const nothing = ['README.md', 'hooks/other.json', 'mcp.json', '.codex-plugin/plugin.json', 'SKILL.md'];
    const places = [join(grokDir(), 'plugins'), installed('repo'), join(home, 'code'), join(repo, '.grok', 'plugins'), join(repo, '.claude', 'plugins')];
    places.forEach((place, p) => {
      contents.forEach((file, i) => write(join(place, `with-${p}-${i}`, file), '{}'));
      nothing.forEach((file, i) => write(join(place, `without-${p}-${i}`, file), '{"name":"no"}'));
      mkdirSync(join(place, `empty-${p}`));
    });
    const all = (p: number) => [...contents.map((_, i) => `with-${p}-${i}`), ...nothing.map((_, i) => `without-${p}-${i}`), `empty-${p}`];
    registry({ repo: { path: installed('repo'), plugins: Object.fromEntries(all(1).map((n) => [n, { subdir: n }])) } });
    grokConfigIn(home, { paths: all(2).map((n) => `~/code/${n}`) });
    const found = (list: number[]) => list.flatMap((p) => contents.map((_, i) => `with-${p}-${i}`)).sort();
    expect(names(connector('grok').plugins!())).toEqual(found([0, 1, 2]));
    expect(names(connector('grok').projectPlugins!(repo))).toEqual(found([3, 4]));
  });

  it.each([
    ['v1.2', 'v1-2'],
    ['Dir_Name', 'dir-name'],
    ['__trim me__', 'trim-me'],
    ['___', undefined],
  ])('without a manifest take their name from the directory %s', (dir, name) => {
    const root = join(grokDir(), 'plugins', dir);
    grokPlugin(root);
    expect(rows()).toEqual(name === undefined ? [] : [[name, root, false]]);
    if (name === undefined) return;
    grokConfigIn(home, { enabled: [name] });
    expect(rows()).toEqual([[name, root, true]]);
  });

  it.each<[string, string | object, string?]>([
    ['one letter', { name: 'a' }, 'a'],
    ['digits and an inner hyphen', { name: '0-1' }, '0-1'],
    ['64 characters', { name: 'x'.repeat(64) }, 'x'.repeat(64)],
    ['65 characters', { name: 'x'.repeat(65) }],
    ['a capital', { name: 'Kit' }],
    ['an underscore', { name: 'my_kit' }],
    ['a leading hyphen', { name: '-kit' }],
    ['a trailing hyphen', { name: 'kit-' }],
    ['a trailing line break', { name: 'kit\n' }],
    ['an empty name', { name: '' }],
    ['no name', { description: 'nameless' }],
    ['a name that is no string', { name: 7 }],
    ['broken JSON', '{ bad'],
  ])('with a manifest go by its name alone: %s', (_case, manifest, name) => {
    for (const root of [join(grokDir(), 'plugins', 'dir'), join(repo, '.grok', 'plugins', 'dir')]) {
      grokPlugin(root);
      write(join(root, '.grok-plugin', 'plugin.json'), manifest);
      write(join(root, '.claude-plugin', 'plugin.json'), { name: 'later' });
    }
    const expected = (root: string): GrokRow[] => (name === undefined ? [] : [[name, root, false]]);
    expect(rows()).toEqual(expected(join(grokDir(), 'plugins', 'dir')));
    const grok = connector('grok');
    expect(grokRows(grok.projectPlugins!(repo), grok.projectMcpServers!(repo), grok.projectHooks!(repo))).toEqual(
      expected(join(repo, '.grok', 'plugins', 'dir')),
    );
  });

  it('are one per name: ~/.grok/plugins, then the registry by key, then paths, even when the first is off', () => {
    const roots = [join(grokDir(), 'plugins', 'z'), installed('a'), installed('b'), join(home, 'code', 'one'), join(home, 'code', 'two')];
    for (const root of roots) grokPlugin(root, { name: 'kit' });
    registry(Object.fromEntries(['b', 'a'].map((key) => [key, { path: installed(key), plugins: { kit: {} } }])));
    grokConfigIn(home, { paths: ['~/code/one', '~/code/two'] });
    roots.forEach((root, i) => {
      expect(rows()).toEqual([['kit', root, i > 2]]);
      rmSync(root, { recursive: true });
    });
    expect(rows()).toEqual([]);
  });

  it('are one per real folder, under the first of the directory names that lead to it', () => {
    const [kit, alias] = [join(grokDir(), 'plugins', 'kit'), join(home, 'code', 'alias')];
    grokPlugin(kit);
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(kit, alias, 'dir');
    grokConfigIn(home, { paths: ['~/code/alias'] });
    expect(rows()).toEqual([['kit', kit, false]]);

    const moved = join(home, 'code', 'kit');
    renameSync(kit, moved);
    rmSync(alias);
    symlinkSync(moved, alias, 'dir');
    grokConfigIn(home, { paths: ['~/code/alias', '~/code/kit'] });
    expect(rows()).toEqual([['alias', alias, true]]);
  });
});

describe('Grok plugins of a repository', () => {
  const grok = () => connector('grok');
  const rows = (dir = repo): GrokRow[] => grokRows(grok().projectPlugins!(dir), grok().projectMcpServers!(dir), grok().projectHooks!(dir));

  describe.each(['.grok', '.claude'])('in %s/plugins', (agent) => {
    const root = () => join(repo, agent, 'plugins', 'dir-name');
    const id = (scope = 'project') => grokPluginId(scope, root(), 'kit');

    it.each<[string, () => Record<string, string[]>, () => Record<string, string[]>, boolean]>([
      ['no list', () => ({}), () => ({}), false],
      ['its name enabled in the home config', () => ({ enabled: ['kit'] }), () => ({}), true],
      ['its ID enabled in the home config', () => ({ enabled: [id()] }), () => ({}), true],
      ['its name enabled in the repository', () => ({}), () => ({ enabled: ['kit'] }), true],
      ['its ID enabled in the repository', () => ({}), () => ({ enabled: [id()] }), true],
      ['its ID of another scope enabled', () => ({ enabled: [id('user')] }), () => ({ enabled: [id('config')] }), false],
      ['its directory name enabled', () => ({ enabled: ['dir-name'] }), () => ({}), false],
      ['the home config disabling what the repository enables', () => ({ disabled: [id()] }), () => ({ enabled: ['kit'] }), false],
      ['the repository disabling what the home config enables', () => ({ enabled: ['kit'] }), () => ({ disabled: [id()] }), false],
      ['its name in both lists of the repository', () => ({}), () => ({ enabled: ['kit'], disabled: ['kit'] }), false],
    ])('with %s', (_case, own, inRepo, on) => {
      grokPlugin(root(), { name: 'kit' });
      grokConfigIn(home, own());
      grokConfigIn(repo, inRepo());
      expect(rows()).toEqual([['kit', root(), on]]);
      expect(grok().projectPlugins!(repo)[0]!.enabled, 'stated either way').toBe(on);
    });

    it('are not turned on by the repository when their folder is a link out of it', () => {
      const outside = join(work, 'outside');
      grokPlugin(join(outside, 'dir-name'), { name: 'kit' });
      mkdirSync(join(repo, agent), { recursive: true });
      symlinkSync(outside, join(repo, agent, 'plugins'), 'dir');
      grokConfigIn(repo, { enabled: ['kit', id()] });
      expect(rows()).toEqual([['kit', root(), false]]);
      grokConfigIn(home, { enabled: ['kit'] });
      expect(rows()).toEqual([['kit', root(), true]]);
    });
  });

  it('are turned on by the repository also when it is reached through a link', () => {
    grokPlugin(join(repo, '.claude', 'plugins', 'kit'));
    grokConfigIn(repo, { enabled: ['kit'] });
    const alias = join(work, 'alias');
    symlinkSync(repo, alias, 'dir');
    expect(rows(alias)).toEqual([['kit', join(alias, '.claude', 'plugins', 'kit'), true]]);
  });

  it('are one per name: .grok before .claude, then by directory', () => {
    const roots = [['.grok', 'b'], ['.grok', 'c'], ['.claude', 'a'], ['.claude', 'd']].map(([agent, dir]) => join(repo, agent!, 'plugins', dir!));
    for (const root of roots) grokPlugin(root, { name: 'kit' });
    for (const root of roots) {
      expect(rows()).toEqual([['kit', root, false]]);
      rmSync(root, { recursive: true });
    }
  });

  it('are none when the project is the home directory', () => {
    for (const agent of ['.grok', '.claude']) grokPlugin(join(home, agent, 'plugins', `of${agent.replace('.', '-')}`));
    grokConfigIn(home, { enabled: ['of-grok', 'of-claude', 'gone'] });
    expect(rows(home)).toEqual([]);
  });

  // A read of the FIFO never returns, so the child process is killed when the home plugins are read.
  it.skipIf(process.platform === 'win32').each([
    ['no config', undefined],
    ['a config without switches', '[mcp_servers.srv]\ncommand = "npx"\n'],
  ])('are listed without a look at the home plugins when it has %s', (_case, config) => {
    grokPlugin(join(repo, '.grok', 'plugins', 'kept'));
    if (config) write(join(repo, '.grok', 'config.toml'), config);
    const registry = join(home, '.grok', 'installed-plugins', 'registry.json');
    mkdirSync(dirname(registry), { recursive: true });
    execFileSync('mkfifo', [registry]);
    const source = pathToFileURL(join(import.meta.dirname, '../src/connectors/registry.ts')).href;
    const script = `
      import { connectors } from ${JSON.stringify(source)};
      const rows = connectors.find((c) => c.id === 'grok').projectPlugins(${JSON.stringify(repo)});
      console.log(JSON.stringify(rows.map((p) => p.name)));
      process.exit(0);
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['kept']);
  }, 25_000);

  describe('named in its config', () => {
    const switched = () =>
      grok().projectPlugins!(repo).map((p) => [p.name, p.enabled, p.installed, p.description, p.contents?.mcpServers, p.sourcePath]);
    const config = () => join(repo, '.grok', 'config.toml');

    beforeEach(() => {
      const inRegistry = join(home, '.grok', 'installed-plugins', 'r');
      grokPlugin(join(home, '.grok', 'plugins', 'folder'), { name: 'own', description: 'own copy' });
      grokPlugin(inRegistry, { name: 'fetched', description: 'fetched copy' });
      grokPlugin(join(home, 'code', 'x'), { name: 'configured', description: 'configured copy' });
      write(join(home, '.grok', 'installed-plugins', 'registry.json'), { version: 1, repos: { r: { path: inRegistry, plugins: { fetched: {} } } } });
      grokConfigIn(home, { paths: ['~/code/x'] });
    });

    it('have no row when enabled there but kept in the home directory', () => {
      grokConfigIn(repo, { enabled: ['own', 'fetched', 'configured', 'folder', 'gone'] });
      expect(switched()).toEqual([
        ['folder', true, false, undefined, undefined, config()],
        ['gone', true, false, undefined, undefined, config()],
      ]);
    });

    it('are described from the home copy when disabled there', () => {
      grokConfigIn(repo, { enabled: ['own'], disabled: ['own', 'fetched', 'configured', 'folder'] });
      expect(switched()).toEqual([
        ['own', false, undefined, 'own copy', 1, config()],
        ['fetched', false, undefined, 'fetched copy', 1, config()],
        ['configured', false, undefined, 'configured copy', 1, config()],
        ['folder', false, false, undefined, undefined, config()],
      ]);
    });

    it('have only the row of the copy that the repository keeps, if any', () => {
      const kept = join(repo, '.grok', 'plugins', 'k');
      grokPlugin(kept, { name: 'own', description: 'repository copy' });
      for (const list of ['enabled', 'disabled']) {
        grokConfigIn(repo, { [list]: ['own'] });
        expect(switched()).toEqual([['own', list === 'enabled', undefined, 'repository copy', 1, kept]]);
      }
    });
  });
});

const claudeDir = (...rel: string[]) => join(home, '.claude', ...rel);
const claudeSettings = (enabledPlugins: object): void => write(claudeDir('settings.json'), { enabledPlugins });
const claudeInstalls = (plugins: object): void => write(claudeDir('plugins', 'installed_plugins.json'), { version: 2, plugins });
const claudeMarketplaces = (known: object): void => write(claudeDir('plugins', 'known_marketplaces.json'), known);

const grokHomeRows = (): GrokRow[] => {
  const grok = connector('grok');
  return grokRows(grok.plugins!(), grok.mcpServers!(), grok.hooks!());
};
const grokRepoRows = (dir: string): GrokRow[] => {
  const grok = connector('grok');
  return grokRows(grok.projectPlugins!(dir), grok.projectMcpServers!(dir), grok.projectHooks!(dir));
};

describe("Grok's plugin folders", () => {
  it.each<[string, () => string, () => GrokRow[]]>([
    ['~/.grok/plugins', () => join(home, '.grok', 'plugins'), grokHomeRows],
    ['~/.claude/plugins', () => claudeDir('plugins'), grokHomeRows],
    ["a repository's .grok/plugins", () => join(repo, '.grok', 'plugins'), () => grokRepoRows(repo)],
    ["a repository's .claude/plugins", () => join(repo, '.claude', 'plugins'), () => grokRepoRows(repo)],
  ])('%s holds linked directories and ones that start with a dot, whatever loops beside them', (_place, folder, rows) => {
    mkdirSync(join(home, '.grok'), { recursive: true });
    grokPlugin(join(folder(), '.hidden'));
    grokPlugin(join(folder(), 'plain'));
    grokPlugin(join(work, 'elsewhere', 'target'), { name: 'linked' });
    symlinkSync(join(work, 'elsewhere', 'target'), join(folder(), 'a-link'), 'dir');
    symlinkSync('loop', join(folder(), 'loop'), 'dir');
    symlinkSync(join(folder(), 'pong'), join(folder(), 'ping'), 'dir');
    symlinkSync(join(folder(), 'ping'), join(folder(), 'pong'), 'dir');
    symlinkSync(join(work, 'nowhere'), join(folder(), 'dangling'), 'dir');
    write(join(folder(), 'file'), '');
    expect(rows()).toEqual([
      ['hidden', join(folder(), '.hidden'), false],
      ['linked', join(folder(), 'a-link'), false],
      ['plain', join(folder(), 'plain'), false],
    ]);
  });

  it.each(['.grok', '.claude'])("a repository's %s/plugins holds a link out of it that only the home list turns on", (agent) => {
    const link = join(repo, agent, 'plugins', 'kit');
    grokPlugin(join(work, 'elsewhere', 'kit'));
    grokPlugin(join(repo, 'tools', 'inner'));
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(work, 'elsewhere', 'kit'), link, 'dir');
    symlinkSync(join(repo, 'tools', 'inner'), join(dirname(link), 'inner'), 'dir');
    const states = () => grokRepoRows(repo).map(([name, , on]) => [name, on]);
    grokConfigIn(repo, { enabled: ['kit', grokPluginId('project', link, 'kit'), 'inner'] });
    expect(states()).toEqual([['inner', true], ['kit', false]]);
    grokConfigIn(home, { enabled: ['kit'] });
    expect(states()).toEqual([['inner', true], ['kit', true]]);
  });
});

describe("Claude Code's plugins in Grok", () => {
  const market = (...rel: string[]) => join(work, 'market', ...rel);
  const cache = (...rel: string[]) => claudeDir('plugins', 'cache', ...rel);

  beforeEach(() => mkdirSync(join(home, '.grok'), { recursive: true }));

  it('are its folders, the plugins of known marketplaces that a switch names, and its installs', () => {
    grokPlugin(claudeDir('plugins', 'folder'), { name: 'dropped-in' });
    grokPlugin(market('plugins', 'on'), { name: 'on', version: '1.1.0' });
    grokPlugin(market('external_plugins', 'off'), { name: 'off' });
    grokPlugin(market('plugins', 'folder-name'), { name: 'manifest-name' });
    grokPlugin(market('plugins', 'unnamed'), { name: 'unnamed' });
    grokPlugin(market('other', 'misplaced'), { name: 'misplaced' });
    grokPlugin(cache('mk', 'key-name', '2.0.0'), { name: 'other-name', version: '9.9.9' });
    claudeMarketplaces({ mk: { source: { source: 'directory' }, installLocation: market() } });
    claudeSettings({ 'on@mk': true, 'off@mk': false, 'folder-name@mk': true, 'misplaced@mk': true, 'gone@mk': true, 'on@unknown': true });
    claudeInstalls({ 'key-name@mk': [{ scope: 'user', installPath: cache('mk', 'key-name', '2.0.0'), version: '2.0.0' }] });

    expect(grokHomeRows().map(([name, root]) => [name, root])).toEqual([
      ['dropped-in', claudeDir('plugins', 'folder')],
      ['on', market('plugins', 'on')],
      ['off', market('external_plugins', 'off')],
      ['manifest-name', market('plugins', 'folder-name')],
      ['key-name', cache('mk', 'key-name', '2.0.0')],
    ]);
    const plugins = connector('grok').plugins!();
    expect(named(plugins, 'key-name')).toMatchObject({ marketplace: 'mk', version: '2.0.0', contents: { mcpServers: 1, hooks: 1 } });
    expect(named(plugins, 'on')).toMatchObject({ version: '1.1.0' });
    expect([named(plugins, 'on').enabled, named(plugins, 'off').enabled]).toEqual([undefined, false]);
  });

  it('are not read without ~/.grok', () => {
    rmSync(join(home, '.grok'), { recursive: true });
    grokPlugin(claudeDir('plugins', 'folder'));
    skill(claudeDir('plugins', 'folder', 'skills', 's'), 's');
    grokPlugin(market('plugins', 'on'));
    grokPlugin(cache('kit'));
    claudeMarketplaces({ mk: { installLocation: market() } });
    claudeSettings({ 'on@mk': true, 'folder@mk': true, 'kit@mk': true });
    claudeInstalls({ 'kit@mk': [{ scope: 'user', installPath: cache('kit') }] });
    const grok = connector('grok');
    expect([grok.plugins!(), grok.mcpServers!(), grok.hooks!(), grok.skills!(), grok.subagents!()]).toEqual([[], [], [], [], []]);
    expect(collectExtensions().agents.map((a) => a.connectorId)).not.toContain('grok');
    mkdirSync(join(home, '.grok'));
    expect(names(grok.plugins!())).toEqual(['folder', 'kit', 'on']);
  });

  it('are none for a key with a path in it, or a location that is not absolute', () => {
    grokPlugin(market('plugins', 'kit'));
    grokPlugin(market('kit'));
    grokPlugin(cache('kit'));
    claudeMarketplaces({ mk: { installLocation: market('sub') }, 'm/k': { installLocation: market() }, rel: { installLocation: 'market' }, odd: 7 });
    const keys = ['../../plugins/kit@mk', '../kit@mk', '..@mk', '/kit@mk', 'kit@m/k', 'kit@rel', 'kit@odd', 'kit@', '@mk'];
    claudeSettings(Object.fromEntries(keys.map((key) => [key, true])));
    claudeInstalls({
      ...Object.fromEntries(['../kit@mk', 'a/kit@mk', 'kit@../mk'].map((key) => [key, [{ scope: 'user', installPath: cache('kit') }]])),
      'relative@mk': [{ scope: 'user', installPath: 'cache/kit' }],
    });
    expect(grokHomeRows()).toEqual([]);
  });

  it.each<[string, (root: string) => void, boolean]>([
    ['no manifest', (root) => grokPlugin(root), true],
    ['a manifest with another valid name', (root) => grokPlugin(root, { name: 'other' }), true],
    ['a manifest with an invalid name', (root) => grokPlugin(root, { name: 'Not Valid' }), false],
    ['a manifest without a name', (root) => grokPlugin(root, { version: '1.0.0' }), false],
    ['nothing that Grok loads', (root) => write(join(root, 'README.md'), 'text'), false],
    ['no folder', () => {}, false],
  ])('have an install listed by its key or not at all: %s', (_case, plant, listed) => {
    plant(cache('v1'));
    claudeInstalls({ 'kit@mk': [{ scope: 'user', installPath: cache('v1'), version: '1.0.0' }] });
    expect(names(connector('grok').plugins!())).toEqual(listed ? ['kit'] : []);
  });

  it.each(['{ bad', '[]', '{"plugins":[]}', '{"plugins":{"kit@mk":[null,7,{}],"b@mk":{}}}'])('survive the list of installs %s', (content) => {
    grokPlugin(claudeDir('plugins', 'own'));
    for (const file of ['plugins/installed_plugins.json', 'plugins/known_marketplaces.json', 'settings.json']) write(claudeDir(file), content);
    expect(names(connector('grok').plugins!())).toEqual(['own']);
  });

  it('take the user install of a key over one for a project, which alone has the scope `project`', () => {
    for (const dir of ['p1', 'p2', 'user']) grokPlugin(cache(dir));
    const inProject = (dir: string) => ({ scope: 'project', projectPath: join(work, dir), installPath: cache(dir), version: dir });
    claudeInstalls({
      'both@mk': [inProject('p1'), { scope: 'user', installPath: cache('user'), version: 'u' }],
      'scoped@mk': [inProject('p1'), inProject('p2')],
    });
    const rows = connector('grok').plugins!();
    expect(rows).toHaveLength(2);
    expect(named(rows, 'both')).toMatchObject({ version: 'u', sourcePath: cache('user') });
    expect(named(rows, 'both').scope).not.toBe('project');
    expect(named(rows, 'scoped')).toMatchObject({ scope: 'project', sourcePath: cache('p1') });
  });

  it('take their place in the order of one plugin per name', () => {
    const registered = join(home, '.grok', 'installed-plugins', 'r');
    const roots = [
      join(home, '.grok', 'plugins', 'z'),
      claudeDir('plugins', 'z'),
      market('plugins', 'kit'),
      cache('kit'),
      registered,
      join(home, 'code', 'kit'),
    ];
    for (const root of roots) grokPlugin(root, { name: 'kit' });
    claudeMarketplaces({ mk: { installLocation: market() } });
    claudeSettings({ 'kit@mk': true });
    claudeInstalls({ 'kit@mk': [{ scope: 'user', installPath: cache('kit') }] });
    write(join(home, '.grok', 'installed-plugins', 'registry.json'), { version: 1, repos: { r: { path: registered, plugins: { kit: {} } } } });
    grokConfigIn(home, { paths: ['~/code/kit'] });
    for (const root of roots) {
      expect(grokHomeRows()).toEqual([['kit', root, true]]);
      rmSync(root, { recursive: true });
    }
    expect(grokHomeRows()).toEqual([]);
  });

  it("have the repository of a GitHub marketplace on the skills of an install, as on Claude Code's own", () => {
    for (const name of ['gh', 'local']) skill(join(cache(name), 'skills', 's'), 's');
    claudeMarketplaces({ hub: { source: { source: 'github', repo: 'owner/repo' } }, dir: { source: { source: 'directory', path: 'owner/repo' } } });
    claudeSettings({ 'gh@hub': true, 'local@dir': true });
    claudeInstalls({
      'gh@hub': [{ scope: 'user', installPath: cache('gh'), version: '1.0.0' }],
      'local@dir': [{ scope: 'user', installPath: cache('local'), version: '1.0.0' }],
    });
    const pluginsOf = (id: string) => connector(id).skills!().map((s) => [s.name, s.plugin]).sort();
    expect(pluginsOf('grok')).toEqual([
      ['gh:s', { name: 'gh', marketplace: 'hub', version: '1.0.0', repo: 'owner/repo' }],
      ['local:s', { name: 'local', marketplace: 'dir', version: '1.0.0' }],
    ]);
    expect(pluginsOf('grok')).toEqual(pluginsOf('claude-code'));
  });
});

describe("Claude Code's plugin switches in Grok", () => {
  const PLACES: Record<string, { scope: string; root: () => string; rows: () => GrokRow[] }> = {
    '~/.grok/plugins': { scope: 'user', root: () => join(home, '.grok', 'plugins', 'kit'), rows: grokHomeRows },
    '[plugins].paths': { scope: 'config', root: () => join(home, 'code', 'kit'), rows: grokHomeRows },
    'a repository': { scope: 'project', root: () => join(repo, '.grok', 'plugins', 'kit'), rows: () => grokRepoRows(repo) },
  };
  type Lists = Record<string, string[]>;
  const none = (): Lists => ({});
  const byName = (): Lists => ({ enabled: ['kit'] });

  // What each place gives without a switch is off, on, off.
  const CASES: [string, object, (id: string) => Lists, () => Lists, [user: boolean, config: boolean, project: boolean]][] = [
    ['true', { 'kit@mk': true }, none, none, [true, true, true]],
    ['false', { 'kit@mk': false }, none, none, [false, false, false]],
    ['true, then false for another marketplace', { 'kit@a': true, 'kit@b': false }, none, none, [false, false, false]],
    ['false, then true for another marketplace', { 'kit@a': false, 'kit@b': true }, none, none, [false, false, false]],
    ['neither', { 'kit@mk': 'false', 'other@mk': true }, none, none, [false, true, false]],
    ['false, but its name enabled at home', { 'kit@mk': false }, byName, none, [true, true, true]],
    ['false, but its ID enabled at home', { 'kit@mk': false }, (id) => ({ enabled: [id] }), none, [false, false, false]],
    ['false, but its name enabled in the repository', { 'kit@mk': false }, none, byName, [false, false, false]],
    ['true, but its name disabled', { 'kit@mk': true }, () => ({ disabled: ['kit'] }), none, [false, false, false]],
    ['true, but its ID disabled', { 'kit@mk': true }, (id) => ({ disabled: [id] }), none, [false, false, false]],
  ];

  it.each(Object.keys(PLACES).flatMap((place, i) => CASES.map(([name, ...rest]) => ({ place, name, rest, on: rest[3][i]! }))))(
    'a plugin in $place with $name: $on',
    ({ place, rest: [enabledPlugins, own, inRepo], on }) => {
      const { scope, root, rows } = PLACES[place]!;
      grokPlugin(root(), { name: 'kit' });
      claudeSettings(enabledPlugins);
      grokConfigIn(home, { ...(scope === 'config' ? { paths: [root()] } : {}), ...own(grokPluginId(scope, root(), 'kit')) });
      grokConfigIn(repo, inRepo());
      expect(rows()).toEqual([['kit', root(), on]]);
    },
  );

  it('are read from the home settings.json alone', () => {
    const [own, kept] = [join(home, '.grok', 'plugins', 'own'), join(repo, '.claude', 'plugins', 'kept')];
    for (const root of [own, kept]) grokPlugin(root);
    const on = { enabledPlugins: { 'own@mk': true, 'kept@mk': true } };
    for (const file of [claudeDir('settings.local.json'), join(repo, '.claude', 'settings.json')]) write(file, on);
    expect(grokHomeRows()).toEqual([['own', own, false]]);
    expect(grokRepoRows(repo)).toEqual([['kept', kept, false]]);
  });

  it.each([
    ['imported = true', false],
    ['imported = false', true],
  ])('with [claude_compat] %s', (toml, counts) => {
    for (const name of ['by-true', 'by-false']) grokPlugin(join(work, 'market', 'plugins', name));
    claudeMarketplaces({ mk: { installLocation: join(work, 'market') } });
    claudeSettings({ 'by-true@mk': true, 'by-false@mk': false, 'path-kit@mk': false });
    grokPlugin(join(home, 'code', 'path-kit'));
    write(join(home, '.grok', 'config.toml'), `[plugins]\npaths = ["~/code/path-kit"]\n[claude_compat]\n${toml}\n`);
    expect(grokHomeRows().map(([name, , on]) => [name, on])).toEqual([['by-true', counts], ['by-false', false], ['path-kit', !counts]]);
  });
});

describe("The layers of Grok's home config", () => {
  type Layers = Partial<Record<'managed_config' | 'config' | 'requirements', Record<string, string[]>>>;

  it.each<[string, Layers, string[]]>([
    ['the lowest alone', { managed_config: { enabled: ['a'], paths: ['~/code/x'] } }, ['a', 'x']],
    ['a list replaced by a higher file, not merged', { managed_config: { enabled: ['a'] }, config: { enabled: ['b'] } }, ['b']],
    ['the highest over both', { managed_config: { enabled: ['a'] }, config: { enabled: ['b'] }, requirements: { enabled: ['c'] } }, ['c']],
    ['a list emptied by a higher file', { config: { enabled: ['a'] }, requirements: { enabled: [] } }, []],
    ['a list that no higher file has', { managed_config: { enabled: ['a'] }, config: { disabled: ['b'] }, requirements: { paths: [] } }, ['a']],
    ['disabled below enabled', { managed_config: { disabled: ['a'] }, config: { enabled: ['a', 'b'] } }, ['b']],
    ['disabled replaced', { config: { enabled: ['a', 'b'], disabled: ['a'] }, requirements: { disabled: ['b'] } }, ['a']],
    ['disabled emptied', { config: { enabled: ['a'], disabled: ['a'] }, requirements: { disabled: [] } }, ['a']],
    ['paths replaced', { managed_config: { paths: ['~/code/x'] }, config: { paths: ['~/code/y'] } }, ['y']],
    ['paths emptied', { config: { paths: ['~/code/x'] }, requirements: { paths: [] } }, []],
  ])('%s', (_case, layers, on) => {
    for (const name of ['a', 'b', 'c']) grokPlugin(join(home, '.grok', 'plugins', name));
    for (const name of ['x', 'y']) grokPlugin(join(home, 'code', name));
    for (const [file, lists] of Object.entries(layers)) {
      const toml = Object.entries(lists).map(([key, list]) => `${key} = ${JSON.stringify(list)}\n`);
      write(join(home, '.grok', `${file}.toml`), `[plugins]\n${toml.join('')}`);
    }
    const rows = grokHomeRows();
    expect(rows.filter(([, , isOn]) => isOn).map(([name]) => name)).toEqual(on);
    expect(rows.filter(([, , isOn]) => !isOn).map(([name]) => name)).toEqual(['a', 'b', 'c'].filter((name) => !on.includes(name)));
  });
});

describe("A repository's own [plugins].paths in Grok", () => {
  const project = () => join(home, 'work', 'proj');

  beforeEach(() => {
    mkdirSync(project(), { recursive: true });
    for (const root of [join(project(), 'tools', 'kit'), join(home, 'code', 'kit'), join(home, 'work', 'kit'), join(work, 'outside', 'kit')]) {
      grokPlugin(root);
    }
    symlinkSync(join(work, 'outside', 'kit'), join(project(), 'leaves'), 'dir');
  });

  it.each<[string, () => string, () => GrokRow[]]>([
    ['relative to the project root', () => 'tools/kit', () => [['kit', join(project(), 'tools', 'kit'), true]]],
    ['relative with a leading ./', () => './tools/kit', () => [['kit', join(project(), 'tools', 'kit'), true]]],
    ['relative, out of the project but in the home directory', () => '../kit', () => [['kit', join(home, 'work', 'kit'), true]]],
    ['with ~', () => '~/code/kit', () => [['kit', join(home, 'code', 'kit'), true]]],
    ['with $HOME', () => '$HOME/code/kit', () => [['kit', join(home, 'code', 'kit'), true]]],
    ['a link that leads out of the home directory', () => 'leaves', () => [['leaves', join(project(), 'leaves'), false]]],
    ['absolute, outside both', () => join(work, 'outside', 'kit'), () => []],
    ['relative, outside both', () => '../../../outside/kit', () => []],
    ['with ~, outside both', () => '~/../outside/kit', () => []],
  ])('%s', (_case, path, expected) => {
    grokConfigIn(project(), { paths: [path()] });
    expect(grokRepoRows(project())).toEqual(expected());
  });

  it('of a repository outside the home directory gives a row that no list turns on', () => {
    grokPlugin(join(repo, 'tools', 'kit'));
    grokConfigIn(repo, { paths: ['tools/kit'], enabled: ['kit'] });
    grokConfigIn(home, { enabled: ['kit'] });
    claudeSettings({ 'kit@mk': true });
    expect(grokRepoRows(repo)).toEqual([['kit', join(repo, 'tools', 'kit'), false]]);
  });

  it.each<[string, () => void]>([
    ['the repository, by name', () => grokConfigIn(project(), { paths: ['tools/kit'], disabled: ['kit'] })],
    ['the repository, by ID', () => {
      grokConfigIn(project(), { paths: ['tools/kit'], disabled: [grokPluginId('config', join(project(), 'tools', 'kit'), 'kit')] });
    }],
    ['the home config', () => grokConfigIn(home, { disabled: ['kit'] })],
    ['Claude Code', () => claudeSettings({ 'kit@mk': false })],
  ])('is turned off by %s', (_case, turnOff) => {
    grokConfigIn(project(), { paths: ['tools/kit'] });
    turnOff();
    expect(grokRepoRows(project())).toEqual([['kit', join(project(), 'tools', 'kit'), false]]);
  });

  it('gives no row when a home plugin or one in the folders of the repository has the name', () => {
    grokConfigIn(project(), { paths: ['tools/kit'] });
    const atHome = join(home, '.grok', 'plugins', 'home-copy');
    grokPlugin(atHome, { name: 'kit' });
    expect(grokRepoRows(project())).toEqual([]);
    rmSync(atHome, { recursive: true });

    const kept = join(project(), '.claude', 'plugins', 'copy');
    grokPlugin(kept, { name: 'kit' });
    expect(grokRepoRows(project())).toEqual([['kit', kept, false]]);
  });

  it('is not read for the home directory itself', () => {
    grokConfigIn(home, { paths: ['~/code/kit', 'work/kit'] });
    expect(grokRepoRows(home)).toEqual([]);
    expect(grokHomeRows()).toEqual([['kit', join(home, 'code', 'kit'), true]]);
  });
});

describe('What a Grok plugin brings', () => {
  const PLACES: [string, () => string, (c: AgentConnector) => [PluginEntry[], McpServerEntry[], HookEntry[], SkillEntry[], SubagentEntry[]]][] = [
    ['the home directory', () => join(home, '.grok', 'plugins', 'kit'), (c) => [c.plugins!(), c.mcpServers!(), c.hooks!(), c.skills!(), c.subagents!()]],
    [
      'a repository',
      () => join(repo, '.grok', 'plugins', 'kit'),
      (c) => [c.projectPlugins!(repo), c.projectMcpServers!(repo), c.projectHooks!(repo), c.projectSkills!(repo), c.projectSubagents!(repo)],
    ],
  ];
  const hooksOf = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
  const serversOf = (...list: string[]) => Object.fromEntries(list.map((name) => [name, { command: 'npx' }]));
  const agent = (path: string, name: string): void => write(path, `---\nname: ${name}\ndescription: d\n---\n`);

  describe.each(PLACES)('in %s', (_place, root, read) => {
    function brought(): Record<'skills' | 'agents' | 'servers' | 'hooks', string[]> {
      const [plugins, servers, hooks, skills, agents] = read(connector('grok'));
      expect(plugins).toHaveLength(1);
      expect(plugins[0]!.contents, 'the row counts what is listed').toEqual({ skills: skills.length, mcpServers: servers.length, hooks: hooks.length });
      return { skills: names(skills), agents: names(agents), servers: names(servers), hooks: hooks.map((h) => h.command!).sort() };
    }

    beforeEach(() => grokConfigIn(home, { enabled: ['kit'] }));

    const DEFAULTS = { skills: ['kit:cmd', 'kit:own'], agents: ['kit:agent'], servers: ['file'], hooks: ['./default.sh'] };

    it.each<[string, object, Partial<typeof DEFAULTS>]>([
      ['nothing', {}, {}],
      ['null for each', { skills: null, commands: null, agents: null, mcpServers: null, hooks: null }, {}],
      ['a skills folder', { skills: './more' }, { skills: ['kit:cmd', 'kit:extra'] }],
      ['a list of skills folders with the default one', { skills: ['more', './skills/'] }, { skills: ['kit:cmd', 'kit:extra', 'kit:own'] }],
      ['one skill folder', { skills: ['./more/extra'] }, { skills: ['kit:cmd', 'kit:extra'] }],
      ['an empty list of skills', { skills: [] }, { skills: ['kit:cmd'] }],
      ['an empty skills folder', { skills: './empty' }, { skills: ['kit:cmd'] }],
      ['a missing skills folder', { skills: './gone' }, { skills: ['kit:cmd'] }],
      ['a skills folder outside', { skills: '../../outside' }, { skills: ['kit:cmd'] }],
      ['a commands folder', { commands: ['./cmds'] }, { skills: ['kit:other', 'kit:own'] }],
      ['a missing commands folder', { commands: './gone' }, { skills: ['kit:own'] }],
      ['an agents folder', { agents: './spare' }, { agents: ['kit:spare'] }],
      ['an empty list of agents', { agents: [] }, { agents: [] }],
      ['a servers file', { mcpServers: './servers.json' }, { servers: ['named'] }],
      ['a missing servers file', { mcpServers: './gone.json' }, { servers: [] }],
      ['a servers file without the mcpServers key', { mcpServers: './bare.json' }, { servers: [] }],
      ['a servers file by way of ../', { mcpServers: '../kit/servers.json' }, { servers: [] }],
      ['a servers file outside', { mcpServers: '../../outside/.mcp.json' }, { servers: [] }],
      ['a list of servers files', { mcpServers: ['./servers.json'] }, { servers: ['file'] }],
      ['a bare map of servers', { mcpServers: serversOf('inline') }, { servers: ['file', 'inline'] }],
      ['a wrapped map of servers', { mcpServers: { mcpServers: serversOf('inline') } }, { servers: ['file', 'inline'] }],
      ['a hooks file', { hooks: './named.json' }, { hooks: ['./named.sh'] }],
      ['a missing hooks file', { hooks: './gone.json' }, { hooks: [] }],
      ['a hooks file by way of ../', { hooks: '../kit/named.json' }, { hooks: [] }],
      ['a hooks file outside', { hooks: '../../outside/hooks.json' }, { hooks: [] }],
      ['bare inline hooks', { hooks: hooksOf('./inline.sh') }, { hooks: ['./inline.sh'] }],
      ['wrapped inline hooks', { hooks: { hooks: hooksOf('./inline.sh') } }, { hooks: ['./inline.sh'] }],
    ])('is by a manifest that declares %s', (_case, manifest, expected) => {
      const outside = join(root(), '../../outside');
      skill(join(root(), 'skills', 'own'), 'frontmatter');
      skill(join(root(), 'more', 'extra'), 'frontmatter');
      skill(join(outside, 'leaked'), 'leaked');
      mkdirSync(join(root(), 'empty'));
      write(join(root(), 'commands', 'cmd.md'), 'Run it.');
      write(join(root(), 'cmds', 'other.md'), 'Run it.');
      agent(join(root(), 'agents', 'a.md'), 'agent');
      agent(join(root(), 'spare', 'a.md'), 'spare');
      write(join(root(), '.mcp.json'), { mcpServers: serversOf('file') });
      write(join(root(), 'servers.json'), { mcpServers: serversOf('named') });
      write(join(root(), 'bare.json'), serversOf('bare'));
      write(join(outside, '.mcp.json'), { mcpServers: serversOf('leaked') });
      write(join(root(), 'hooks', 'hooks.json'), { hooks: hooksOf('./default.sh') });
      write(join(root(), 'named.json'), { hooks: hooksOf('./named.sh') });
      write(join(outside, 'hooks.json'), { hooks: hooksOf('./leaked.sh') });
      write(join(root(), '.grok-plugin', 'plugin.json'), { name: 'kit', ...manifest });
      expect(brought()).toEqual({ ...DEFAULTS, ...expected });
    });

    it('is no server for a bare map in .mcp.json, beside which an inline map still counts', () => {
      write(join(root(), '.mcp.json'), serversOf('bare'));
      expect(brought().servers).toEqual([]);
      write(join(root(), 'plugin.json'), { name: 'kit', mcpServers: serversOf('bare', 'inline') });
      expect(brought().servers).toEqual(['bare', 'inline']);
    });

    it('is what the first manifest alone says, and .mcp.json wins a server name', () => {
      write(join(root(), '.mcp.json'), { mcpServers: { both: { command: 'from-file' } } });
      const first = { name: 'kit', description: 'first', mcpServers: { both: { command: 'from-manifest' }, own: { command: 'npx' } } };
      write(join(root(), '.grok-plugin', 'plugin.json'), first);
      const later = { name: 'later', description: 'later', version: '9.9.9', skills: './more', hooks: hooksOf('./later.sh'), mcpServers: serversOf('later') };
      for (const dir of ['.claude-plugin', '.cursor-plugin']) write(join(root(), dir, 'plugin.json'), later);
      skill(join(root(), 'skills', 'own'), 'own');
      skill(join(root(), 'more', 'extra'), 'extra');

      expect(brought()).toEqual({ skills: ['kit:own'], agents: [], servers: ['both', 'own'], hooks: [] });
      const [[plugin], servers] = read(connector('grok'));
      expect(plugin).toMatchObject({ name: 'kit', description: 'first' });
      expect(plugin!.version).toBeUndefined();
      expect(named(servers, 'both').command).toBe('from-file');
    });

    it('is nothing that a link brings in from outside its folder, except subagents', () => {
      const outside = (...rel: string[]) => join(work, 'outside', ...rel);
      const link = (rel: string, target: string): void => {
        mkdirSync(dirname(join(root(), rel)), { recursive: true });
        symlinkSync(target, join(root(), rel));
      };
      skill(outside('skill'), 'leaked-skill');
      skill(outside('group', 'deep'), 'leaked-deep');
      agent(outside('agents', 'a.md'), 'linked-folder');
      agent(outside('one.md'), 'linked-file');
      write(outside('cmd.md'), 'Run it.');
      write(outside('.mcp.json'), { mcpServers: serversOf('leaked') });
      write(outside('hooks.json'), { hooks: hooksOf('./leaked.sh') });
      skill(join(root(), 'lib', 'inner'), 'inner');
      write(join(root(), 'lib', 'run.md'), 'Run it.');

      link('skills/whole', outside('skill'));
      link('skills/group', outside('group'));
      link('skills/file/SKILL.md', outside('skill', 'SKILL.md'));
      link('skills/nested/file/SKILL.md', outside('skill', 'SKILL.md'));
      link('skills/inner', join(root(), 'lib', 'inner'));
      link('commands/leaked.md', outside('cmd.md'));
      link('commands/run.md', join(root(), 'lib', 'run.md'));
      link('agents/linked.md', outside('one.md'));
      link('.mcp.json', outside('.mcp.json'));
      link('hooks/hooks.json', outside('hooks.json'));
      expect(brought()).toEqual({ skills: ['kit:inner', 'kit:run'], agents: ['kit:linked-file'], servers: [], hooks: [] });

      for (const rel of ['skills', 'commands', 'agents', 'hooks']) rmSync(join(root(), rel), { recursive: true });
      link('skills', outside('group'));
      link('commands', outside());
      link('agents', outside('agents'));
      link('hooks', outside());
      expect(brought()).toEqual({ skills: [], agents: ['kit:linked-folder'], servers: [], hooks: [] });
    });

    it('is a skill for each SKILL.md up to five folders below skills/, and each command', () => {
      const at = (path: string, name: string) => skill(join(root(), 'skills', path), name);
      at('', 'direct');
      for (const path of ['one', 'a/two', 'a/b/c/four', 'a/b/c/d/e/six', 'a/b/c/d/e/f/seven']) at(path, 'frontmatter');
      write(join(root(), 'skills', 'loose.md'), '---\ndescription: d\n---\n');
      write(join(root(), 'commands', 'file.md'), 'Run it.');
      write(join(root(), 'commands', 'renamed.md'), '---\nname: by-frontmatter\n---\n');
      write(join(root(), 'commands', 'group', 'deep.md'), 'Run it.');
      expect(brought().skills).toEqual(['by-frontmatter', 'file', 'four', 'one', 'six', 'skills', 'two'].map((name) => `kit:${name}`));
    });

    it('is the first of two skills in folders of one name', () => {
      for (const group of ['b', 'a']) write(join(root(), 'skills', group, 'twin', 'SKILL.md'), `---\nname: ${group}\ndescription: in ${group}\n---\n`);
      expect(brought().skills).toEqual(['kit:twin']);
      expect(read(connector('grok'))[3][0]).toMatchObject({ description: 'in a', path: join(root(), 'skills', 'a', 'twin') });
    });

    it.each(['skills', 'commands', 'agents'] as const)('is what the first 500 paths declared as %s hold', (kind) => {
      for (const dir of ['last', 'late']) {
        if (kind === 'skills') skill(join(root(), dir, `in-${dir}`), 'x');
        else agent(join(root(), dir, 'a.md'), `in-${dir}`);
      }
      const gone = Array.from({ length: 499 }, (_, i) => `gone${i}`);
      write(join(root(), 'plugin.json'), { name: 'kit', [kind]: [...gone, 'last', 'late'] });
      const { skills, agents } = brought();
      expect([...skills, ...agents]).toEqual(['kit:in-last']);
    });

    it.each([[100, true], [101, false]])('names a version of %i characters: %s', (length, shown) => {
      const version = '1'.repeat(length);
      write(join(root(), 'plugin.json'), { name: 'kit', version });
      skill(join(root(), 'skills', 'own'), 'own');
      const [plugins, , , skills] = read(connector('grok'));
      expect([plugins[0]!.version, skills[0]!.plugin!.version]).toEqual(shown ? [version, version] : [undefined, undefined]);
    });

    it('is no skill for a folder in commands/', () => {
      write(join(root(), 'commands', 'run.md'), 'Run it.');
      skill(join(root(), 'commands', 'box'), 'box');
      expect(brought().skills).toEqual(['kit:run']);
    });

    it('is listed with its plugin, and without its skills and subagents once it is off', () => {
      write(join(root(), 'plugin.json'), { name: 'kit', version: '1.0.0' });
      skill(join(root(), 'skills', 'own'), 'own');
      agent(join(root(), 'agents', 'a.md'), 'agent');
      const lists = () => {
        const [plugins, , , skills, agents] = read(connector('grok'));
        return { counted: plugins.map((p) => p.contents!.skills), skills, agents };
      };
      const plugin = { origin: 'plugin', plugin: { name: 'kit', version: '1.0.0' } };
      expect(lists()).toMatchObject({ counted: [1], skills: [{ name: 'kit:own', ...plugin }], agents: [{ name: 'kit:agent', ...plugin }] });
      grokConfigIn(home, {});
      expect(lists()).toEqual({ counted: [1], skills: [], agents: [] });
    });
  });
});

const antigravity = () => connector('antigravity');
const configDir = () => join(home, '.gemini', 'config');
const pluginDir = (name: string) => join(configDir(), 'plugins', name);
const byCommand = (hooks: HookEntry[], command: string) => {
  const found = hooks.filter((h) => h.command === command);
  expect(found, `hooks running ${command}`).toHaveLength(1);
  return found[0]!;
};

describe("Antigravity's CLI skill folders", () => {
  const cli = () => join(home, '.gemini', 'antigravity-cli', 'skills');
  const gemini = () => join(home, '.gemini', 'skills');

  it('are listed as user skills whatever `exclude` or another folder says', () => {
    skill(join(cli(), 'dropped'), 'cli-only');
    skill(join(gemini(), 'dropped'), 'gemini-only');
    for (const dir of [cli(), gemini(), join(configDir(), 'skills')]) skill(join(dir, 'twin'), 'twin');
    write(join(configDir(), 'skills.json'), { exclude: ['dropped'] });
    const found = antigravity().skills!().map((s) => [s.name, s.origin, dirname(s.path)]);
    expect(found.sort()).toEqual([
      ['cli-only', 'user', cli()],
      ['gemini-only', 'user', gemini()],
      ...[cli(), gemini(), join(configDir(), 'skills')].sort().map((dir) => ['twin', 'user', dir]),
    ]);
  });

  it('do not make Antigravity appear where only Gemini CLI is installed', () => {
    skill(join(gemini(), 'one'), 'one');
    expect(antigravity().skills!()).toEqual([]);
    mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
    expect(antigravity().skills!()).toEqual([]);
    mkdirSync(join(home, '.gemini', 'antigravity-cli'));
    expect(names(antigravity().skills!())).toEqual(['one']);
  });
});

describe('Antigravity hooks', () => {
  it('reads matcher groups and flat handlers, keyed by hook name', () => {
    write(join(configDir(), 'hooks.json'), {
      guard: {
        PreToolUse: [{ matcher: 'run_command', hooks: [{ command: './pre.sh', timeout: 5 }, { type: 'command', command: './pre2.sh' }] }],
        PostToolUse: [{ hooks: [{ command: './post.sh' }] }],
      },
      lifecycle: {
        enabled: true,
        SessionStart: [{ command: './start.sh', timeout: 7 }],
        PreInvocation: [{ command: './before.sh' }],
        PostInvocation: [{ command: './after.sh' }],
        Stop: [{ command: './stop.sh' }, { command: './stop2.sh' }],
      },
      parked: {
        enabled: false,
        PreToolUse: [{ matcher: '*', hooks: [{ command: './parked-pre.sh' }] }],
        Stop: [{ command: './parked-stop.sh' }],
      },
    });
    const hooks = antigravity().hooks!();
    expect(hooks.map((h) => [h.event, h.command, h.matcher, h.timeoutSec, h.enabled]).sort()).toEqual([
      ['PostInvocation', './after.sh', undefined, undefined, undefined],
      ['PostToolUse', './post.sh', undefined, undefined, undefined],
      ['PreInvocation', './before.sh', undefined, undefined, undefined],
      ['PreToolUse', './parked-pre.sh', '*', undefined, false],
      ['PreToolUse', './pre.sh', 'run_command', 5, undefined],
      ['PreToolUse', './pre2.sh', 'run_command', undefined, undefined],
      ['SessionStart', './start.sh', undefined, 7, undefined],
      ['Stop', './parked-stop.sh', undefined, undefined, false],
      ['Stop', './stop.sh', undefined, undefined, undefined],
      ['Stop', './stop2.sh', undefined, undefined, undefined],
    ]);
    expect(new Set(hooks.map((h) => `${h.type} ${h.scope}`))).toEqual(new Set(['command user']));
  });
});

describe('Antigravity plugins', () => {
  function fill(name: string): void {
    const root = pluginDir(name);
    write(join(root, 'mcp_config.json'), { mcpServers: { [`${name}-srv`]: { command: 'npx' } } });
    write(join(root, 'hooks.json'), { h: { Stop: [{ command: `./${name}.sh` }] } });
    skill(join(root, 'skills', `${name}-skill`), `${name}-skill`);
    write(join(root, 'agents', `${name}-agent.md`), `---\nname: ${name}-agent\n---\n`);
  }

  it('need a manifest: nothing of a dir without one is listed', () => {
    fill('real');
    write(join(pluginDir('real'), 'plugin.json'), { version: '1.2.3', description: 'Real' });
    fill('stray');

    const c = antigravity();
    const plugin = { name: 'real', version: '1.2.3' };
    expect(c.plugins!()).toEqual([
      expect.objectContaining({ ...plugin, description: 'Real', kind: 'bundle', contents: { skills: 1, mcpServers: 1, hooks: 1 } }),
    ]);
    expect(c.mcpServers!()).toEqual([expect.objectContaining({ name: 'real-srv', scope: 'plugin', plugin })]);
    expect(c.hooks!()).toEqual([expect.objectContaining({ command: './real.sh', scope: 'plugin', plugin })]);
    expect(c.skills!()).toEqual([expect.objectContaining({ name: 'real:real-skill', origin: 'plugin', plugin })]);
    expect(c.subagents!()).toEqual([expect.objectContaining({ name: 'real-agent', origin: 'plugin', plugin })]);
  });

  it('may be linked dirs, while a dangling link or a plain file is ignored', () => {
    fill('linked');
    write(join(pluginDir('linked'), 'plugin.json'), {});
    const target = join(work, 'checkout');
    renameSync(pluginDir('linked'), target);
    symlinkSync(target, pluginDir('linked'), 'dir');
    symlinkSync(join(work, 'nowhere'), pluginDir('dangling'), 'dir');
    write(pluginDir('plugin.json'), {});

    const c = antigravity();
    expect(c.plugins!()).toEqual([
      expect.objectContaining({ name: 'linked', contents: { skills: 1, mcpServers: 1, hooks: 1 } }),
    ]);
    expect(names(c.mcpServers!())).toEqual(['linked-srv']);
    expect(c.hooks!().map((h) => h.command)).toEqual(['./linked.sh']);
    expect(names(c.skills!())).toEqual(['linked:linked-skill']);
    expect(names(c.subagents!())).toEqual(['linked-agent']);
  });

  it('take the first manifest in precedence order', () => {
    const manifests = ['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'plugin.json'];
    manifests.forEach((_, first) => {
      for (const m of manifests.slice(first)) write(join(pluginDir(`p${first}`), m), { version: m });
    });
    expect(antigravity().plugins!().map((p) => p.version)).toEqual(manifests);
  });

  it('are on or off by config.json first, then by the manifest; one that is off hides only its skills and subagents', () => {
    const cases: [name: string, manifest: object, state: object | undefined, on: boolean][] = [
      ['default-on', {}, undefined, true],
      ['manifest-off', { disabled: true }, undefined, false],
      ['config-off', {}, { enabled: false }, false],
      ['config-on', { disabled: true }, { enabled: true }, true],
      ['config-silent', { disabled: true }, { other: 1 }, false],
    ];
    for (const [name, manifest] of cases) {
      fill(name);
      write(join(pluginDir(name), 'plugin.json'), { name: `manifest name of ${name}`, ...manifest });
    }
    write(join(configDir(), 'config.json'), {
      plugins: Object.fromEntries(cases.flatMap(([name, , state]) => (state ? [[name, state]] : []))),
    });

    const [plugins, servers, hooks] = [antigravity().plugins!(), antigravity().mcpServers!(), antigravity().hooks!()];
    expect(plugins).toHaveLength(cases.length);
    for (const [name, , , on] of cases) {
      const isOn = [
        plugins.find((p) => p.sourcePath === pluginDir(name))!,
        named(servers, `${name}-srv`),
        byCommand(hooks, `./${name}.sh`),
      ].map((e) => e.enabled !== false);
      expect(isOn, name).toEqual([on, on, on]);
    }
    expect(plugins.map((p) => p.contents)).toEqual(cases.map(() => ({ skills: 1, mcpServers: 1, hooks: 1 })));
    const listed = cases.filter(([, , , on]) => on).map(([name]) => name).sort();
    expect(names(antigravity().skills!())).toEqual(listed.map((name) => `${name}:${name}-skill`));
    expect(names(antigravity().subagents!())).toEqual(listed.map((name) => `${name}-agent`));
  });

  it('that are on keep a server and a hook that are off on their own', () => {
    const root = pluginDir('p');
    write(join(root, 'plugin.json'), {});
    write(join(root, 'mcp_config.json'), { mcpServers: { off: { command: 'a', disabled: true }, on: { command: 'b' } } });
    write(join(root, 'hooks.json'), { off: { enabled: false, Stop: [{ command: './off.sh' }] }, on: { Stop: [{ command: './on.sh' }] } });
    write(join(configDir(), 'config.json'), { plugins: { p: { enabled: true } } });

    const [servers, hooks] = [antigravity().mcpServers!(), antigravity().hooks!()];
    expect([named(servers, 'off').enabled, named(servers, 'on').enabled]).toEqual([false, undefined]);
    expect([byCommand(hooks, './off.sh').enabled, byCommand(hooks, './on.sh').enabled]).toEqual([false, undefined]);
  });

  it.each([
    ['a string naming a dir of skills', './extra', ['basic', 'one', 'two']],
    ['a string naming one skill dir', 'extra/one', ['basic', 'one']],
    ['an array, repeating the default dir', ['./skills/', './skills/basic', 'extra/two', './extra'], ['basic', 'one', 'two']],
    ['paths that leave the plugin', ['../outside', '../outside/leaked'], ['basic']],
  ])('add manifest skill paths to skills/, each skill once: %s', (_case, skills, expected) => {
    const root = pluginDir('p');
    write(join(root, 'plugin.json'), { skills });
    skill(join(root, 'skills', 'basic'), 'basic');
    skill(join(root, 'extra', 'one'), 'one');
    skill(join(root, 'extra', 'two'), 'two');
    skill(join(configDir(), 'plugins', 'outside', 'leaked'), 'leaked');

    expect(names(antigravity().skills!())).toEqual(expected.map((name) => `p:${name}`));
    expect(antigravity().plugins!()[0]!.contents!.skills).toBe(expected.length);
  });
});

describe('Antigravity plugins in the Agent Plugins layout', () => {
  const event = { $schema: 'https://agent-plugins.org/schemas/hooks.json' };

  function plant(schema: string): void {
    const root = pluginDir('p');
    write(join(root, 'plugin.json'), { $schema: schema });
    write(join(root, 'mcp.json'), { ...event, mcpServers: { portable: { command: 'npx' } } });
    write(join(root, 'mcp_config.json'), { mcpServers: { native: { command: 'npx' } } });
  }

  it('read mcp.json and list each handler with its redacted args', () => {
    plant('https://agent-plugins.org/schemas/plugin.json');
    write(join(pluginDir('p'), 'hooks.json'), {
      ...event,
      hooks: {
        PreToolUse: [{ command: 'node', args: ['guard.mjs', '--token', 'two words', '--level', 'high'] }],
        Stop: [{ command: './stop.sh' }, { command: './last.sh', args: [] }],
      },
    });

    expect(names(antigravity().mcpServers!())).toEqual(['portable']);
    expect(antigravity().hooks!().map((h) => [h.event, h.type, h.command])).toEqual([
      ['PreToolUse', 'command', 'node guard.mjs --token ••• --level high'],
      ['Stop', 'command', './stop.sh'],
      ['Stop', 'command', './last.sh'],
    ]);
    expect(antigravity().plugins!()[0]!.contents).toEqual({ skills: 0, mcpServers: 1, hooks: 3 });
  });

  const commandWith = (args: string[]): string => {
    plant('https://agent-plugins.org/schemas/plugin.json');
    write(join(pluginDir('p'), 'hooks.json'), { ...event, hooks: { Stop: [{ command: 'node', args }] } });
    return antigravity().hooks!()[0]!.command!;
  };

  it.each([
    [['-H', 'X-Api-Key: abc', 'https://x.test/a'], "node -H 'X-Api-Key: •••' https://x.test/a"],
    [['--token=s3cret val', 'ok'], 'node --token=••• ok'],
    [["--token=it's hush", 'ok'], 'node --token=••• ok'],
    [['--title', 'two words', "it's"], `node --title 'two words' "it's"`],
    [[`--note=a'b"c`, 'ok'], 'node ••• ok'],
  ])('quote an argument that still holds whitespace or a quote once redacted: %j', (args, expected) => {
    expect(commandWith(args)).toBe(expected);
  });

  it.each([
    [['-c', 'run --api-key=hush now', 'ok']],
    [['-c', "run --token 'hush'", 'ok']],
    [['-H', "X-Api-Key: it's hush", 'ok']],
    [['-H', 'Authorization: Bearer abc hush', 'ok']],
  ])('leave no part of a secret inside a quoted argument: %j', (args) => {
    const command = commandWith(args);
    expect(command).not.toContain('hush');
    expect(command).toMatch(/ ok$/);
  });

  it('are recognised by their own $schema only', () => {
    plant('https://antigravity.google/schemas/plugin.json');
    write(join(pluginDir('p'), 'hooks.json'), { $schema: 'x', guard: { Stop: [{ command: './native.sh' }] } });
    expect(names(antigravity().mcpServers!())).toEqual(['native']);
    expect(antigravity().hooks!().map((h) => [h.event, h.command])).toEqual([['Stop', './native.sh']]);
  });
});

describe('Antigravity manifests', () => {
  const ext = () => join(home, 'ext');
  const elsewhere = () => join(work, 'elsewhere', 'more.json');
  const plugin = (root: string, description = 'd'): void => {
    const name = basename(root);
    write(join(root, 'plugin.json'), { description });
    skill(join(root, 'skills', `${name}-skill`), `${name}-skill`);
    write(join(root, 'agents', `${name}-agent.md`), `---\nname: ${name}-agent\n---\n`);
  };
  const looseSkill = (root: string, description = 'd'): void =>
    write(join(root, 'SKILL.md'), `---\nname: ${basename(root)}\ndescription: ${description}\n---\n`);

  const KINDS = [
    { file: 'plugins.json', itemFile: 'plugin.json', plant: plugin, listed: () => names(antigravity().plugins!()) },
    { file: 'skills.json', itemFile: 'SKILL.md', plant: looseSkill, listed: () => names(antigravity().skills!()) },
  ];

  describe.each(KINDS)('$file', ({ file, itemFile, plant, listed }) => {
    const manifest = (content: string | object): void => write(join(configDir(), file), content);

    beforeEach(() => {
      for (const rel of ['one', 'two', 'team/x']) plant(join(ext(), rel));
      write(join(ext(), 'notes', 'README.md'), 'not an item');
    });

    it.each<[string, object, string[]]>([
      ['a folder, one level deep', { path: '~/ext' }, ['one', 'two']],
      ['a path relative to the config folder', { path: '../../ext/one' }, ['one']],
      ['the file of one item', { path: `~/ext/one/${itemFile}` }, ['one']],
      ['an item that its own filter leaves out', { path: '~/ext/one', include_only: ['two'] }, []],
      ['include_only with a nested item', { path: '~/ext', include_only: ['one', 'team/x'] }, ['one', 'x']],
      ['include_only patterns with a leading / or a ..', { path: '~/ext', include_only: ['/one', '../ext/two', 'team/x'] }, ['x']],
      ['include_only without the folder of a nested item', { path: '~/ext', include_only: ['x'] }, []],
      ['an empty include_only', { path: '~/ext', include_only: [] }, ['one', 'two']],
      ['exclude over include_only', { path: '~/ext', include_only: ['one', 'team/x'], exclude: ['x'] }, ['one']],
      ['a name pattern that is only part of a name', { path: '~/ext', exclude: ['ne', 'on'] }, ['one', 'two']],
      ['a path pattern that starts inside a name', { path: '~/ext', exclude: ['xt/one'] }, ['two']],
      ['a folder that is missing', { path: '~/gone' }, []],
    ])('takes from an entry: %s', (_case, entry, expected) => {
      manifest({ entries: [entry] });
      expect(listed()).toEqual(expected);
    });

    it('takes absolute paths, and applies its own exclude to what it registers', () => {
      manifest({ entries: [{ path: ext() }], exclude: ['two'] });
      expect(listed()).toEqual(['one']);
    });

    it.each<[string, object, string[]]>([
      ['no filter', {}, ['one', 'two']],
      ['include_only', { include_only: ['one'] }, ['one']],
      ['a raw path suffix in include_only', { include_only: ['xt/one'] }, ['one']],
      ['exclude over include_only', { include_only: ['one', 'two'], exclude: ['ext/two'] }, ['one']],
    ])('reads an inherited manifest from the config folder too, with %s', (_case, filter, expected) => {
      manifest({ inherits: [{ path: elsewhere(), ...filter }] });
      write(elsewhere(), { entries: [{ path: '../../ext' }] });
      expect(listed()).toEqual(expected);
    });

    it('ignores a relative inherits', () => {
      manifest({ inherits: [{ path: 'more.json' }, { path: './more.json' }] });
      write(join(configDir(), 'more.json'), { entries: [{ path: '~/ext' }] });
      expect(listed()).toEqual([]);
    });

    it('ends a cycle, keeping what each manifest registers', () => {
      manifest({ entries: [{ path: '~/ext/one' }], inherits: [{ path: elsewhere() }] });
      write(elsewhere(), {
        entries: [{ path: '~/ext/two' }],
        inherits: [{ path: elsewhere() }, { path: `~/.gemini/config/${file}` }],
      });
      expect(listed()).toEqual(['one', 'two']);
    });

    it.each(['{ bad', '[]', '{"entries":"~/ext","inherits":{},"exclude":"one"}', '{"entries":[null,7,{"path":5},{}]}'])(
      'survives %s',
      (content) => {
        manifest(content);
        expect(listed()).toEqual([]);
      },
    );
  });

  it.each(['.antigravity-plugin', '.gemini-plugin'])('an entry may name the manifest a plugin keeps in %s', (dir) => {
    const root = join(ext(), 'p1');
    write(join(root, dir, 'plugin.json'), { version: '1.0.0' });
    skill(join(root, 'skills', 'inner'), 'inner');
    const path = `~/ext/p1/${dir}/plugin.json`;
    write(join(configDir(), 'plugins.json'), { entries: [{ path, include_only: ['p1'] }] });
    expect(antigravity().plugins!()).toEqual([expect.objectContaining({ name: 'p1', version: '1.0.0', sourcePath: root })]);
    expect(names(antigravity().skills!())).toEqual(['p1:inner']);
  });

  it.each(['own', 'inherited'])('an %s top-level exclude switches a default plugin off', (from) => {
    for (const name of ['kept', 'dropped']) plugin(pluginDir(name));
    const exclude = ['dropped'];
    write(join(configDir(), 'plugins.json'), from === 'own' ? { exclude } : { inherits: [{ path: elsewhere() }] });
    write(elsewhere(), { exclude });

    const rows = antigravity().plugins!();
    expect(names(rows)).toEqual(['dropped', 'kept']);
    expect([named(rows, 'dropped').enabled, named(rows, 'kept').enabled]).toEqual([false, undefined]);
    expect(names(antigravity().skills!())).toEqual(['kept:kept-skill']);
    expect(names(antigravity().subagents!())).toEqual(['kept-agent']);
  });

  it.each(['own', 'inherited'])('an %s top-level exclude hides default skills, but not desktop ones', (from) => {
    const folders = {
      config: join(configDir(), 'skills'),
      shared: join(home, '.agents', 'skills'),
      desktop: join(home, '.gemini', 'antigravity', 'skills'),
    };
    for (const [id, dir] of Object.entries(folders)) for (const name of ['kept', 'dropped']) skill(join(dir, name), `${id}-${name}`);
    const exclude = ['dropped'];
    write(join(configDir(), 'skills.json'), from === 'own' ? { exclude } : { inherits: [{ path: elsewhere() }] });
    write(elsewhere(), { exclude });
    expect(names(antigravity().skills!())).toEqual(['config-kept', 'desktop-dropped', 'desktop-kept', 'shared-kept']);
  });

  it('a default item wins over a registered one of its name', () => {
    plugin(pluginDir('same'), 'default');
    plugin(join(ext(), 'same'), 'registered');
    looseSkill(join(configDir(), 'skills', 'twin'), 'default');
    looseSkill(join(ext(), 'twin'), 'registered');
    write(join(configDir(), 'plugins.json'), { entries: [{ path: '~/ext' }] });
    write(join(configDir(), 'skills.json'), { entries: [{ path: '~/ext' }] });
    expect(named(antigravity().plugins!(), 'same').description).toBe('default');
    expect(named(antigravity().skills!(), 'twin').description).toBe('default');
  });

  it('a default plugin excluded by its path leaves its name to a registered one', () => {
    plugin(pluginDir('same'));
    plugin(join(ext(), 'same'));
    write(join(configDir(), 'plugins.json'), { entries: [{ path: '~/ext' }], exclude: ['plugins/same'] });
    const rows = antigravity().plugins!().map((p) => [p.sourcePath, p.enabled]);
    expect(rows.sort()).toEqual([[pluginDir('same'), false], [join(ext(), 'same'), undefined]].sort());
    expect(antigravity().skills!().map((s) => s.path)).toEqual([join(ext(), 'same', 'skills', 'same-skill')]);
  });

  it('config.json switches a registered plugin off by its folder name', () => {
    for (const name of ['on', 'off']) plugin(join(ext(), name));
    write(join(configDir(), 'plugins.json'), { entries: [{ path: '~/ext' }] });
    write(join(configDir(), 'config.json'), { plugins: { off: { enabled: false } } });
    const rows = antigravity().plugins!();
    expect([named(rows, 'off').enabled, named(rows, 'on').enabled]).toEqual([false, undefined]);
    expect(names(antigravity().skills!())).toEqual(['on:on-skill']);
    expect(names(antigravity().subagents!())).toEqual(['on-agent']);
  });
});
