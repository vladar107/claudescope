import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { connectors } from '../src/connectors/registry.js';
import type { AgentConnector, HookEntry, McpServerEntry } from '../src/connectors/types.js';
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
    mkdirSync(root(4));
    const enabledBy = (list: string[]): string[] => {
      write(join(home, '.grok', 'config.toml'), `[plugins]\nenabled = ${JSON.stringify(list)}\n`);
      return connector('grok').plugins!().filter((p) => p.enabled !== false).map((p) => basename(p.sourcePath)).sort();
    };
    expect(enabledBy(['later', 'p0', 'p1', 'p2', 'p3'])).toEqual([]);
    expect(enabledBy(['first-0', 'first-1', 'first-2', 'first-3', 'p4'])).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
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
