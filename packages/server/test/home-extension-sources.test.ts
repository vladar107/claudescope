import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { connectors } from '../src/connectors/registry.js';
import type { AgentConnector, HookEntry, McpServerEntry } from '../src/connectors/types.js';
import { connectorsWithoutMcpInvocationSignal } from '../src/data/agents/capabilities.js';
import { SANDBOXED_SOURCE_ENV } from './sandbox-env.js';

let work: string;
let home: string;
let repo: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-home-sources-')));
  home = join(work, 'home');
  repo = join(work, 'repo');
  saved = Object.fromEntries(Object.keys(SANDBOXED_SOURCE_ENV).map((k) => [k, process.env[k]]));
  for (const [name, path] of Object.entries(SANDBOXED_SOURCE_ENV)) process.env[name] = join(home, path);
});

afterEach(() => {
  Object.assign(process.env, saved);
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

const antigravity = () => connector('antigravity');
const configDir = () => join(home, '.gemini', 'config');
const pluginDir = (name: string) => join(configDir(), 'plugins', name);
const byCommand = (hooks: HookEntry[], command: string) => {
  const found = hooks.filter((h) => h.command === command);
  expect(found, `hooks running ${command}`).toHaveLength(1);
  return found[0]!;
};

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
    expect(c.skills!()).toEqual([expect.objectContaining({ name: 'real-skill', origin: 'plugin', plugin })]);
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
    expect(names(c.skills!())).toEqual(['linked-skill']);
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
    expect(names(antigravity().skills!())).toEqual(listed.map((name) => `${name}-skill`));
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

    expect(names(antigravity().skills!())).toEqual(expected);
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
