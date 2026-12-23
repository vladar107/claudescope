import { join } from 'node:path';
import { atlasDir, inHome, put } from './shared.js';

type Row = Record<string, unknown>;

const md = (fields: Row, body = 'Body.\n'): string =>
  `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${String(v)}`).join('\n')}\n---\n${body}`;
const skill = (dir: string, name: string, description = `The ${name} skill`): string =>
  put(join(dir, name, 'SKILL.md'), md({ name, description }));
const agent = (dir: string, name: string, extra: Row = {}): string =>
  put(join(dir, `${name}.md`), md({ name, description: `The ${name} agent`, ...extra }));

const servers = (tag: string): Row => ({
  docs: { command: 'npx', args: ['-y', '@acme/docs@1.2.3', '--api-key=plain-secret'], env: { API_KEY: 'plain-secret' } },
  [`${tag}-remote`]: { type: 'http', url: 'https://user:plain-secret@api.test/mcp?key=plain-secret', headers: { Authorization: 'Bearer plain-secret' } },
});
const hooks = (tag: string): Row => ({
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `TOKEN=plain-secret ./${tag}.sh`, timeout: 5 }] }],
});
const tomlServers = (tag: string): string => `
[mcp_servers.docs]
command = "npx"
args = ["-y", "@acme/docs@1.2.3"]

[mcp_servers.${tag}_remote]
url = "https://api.test/mcp?key=plain-secret"
`;
const tomlHooks = (tag: string): string => `
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "./${tag}-stop.sh"
`;

function plugin(root: string, name: string): void {
  put(join(root, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0', description: `The ${name} plugin` });
  skill(join(root, 'skills'), 'review');
  agent(join(root, 'agents'), 'reviewer', { model: 'opus' });
  put(join(root, 'commands', 'ship.md'), md({ description: 'Ship it' }));
  put(join(root, '.mcp.json'), { mcpServers: { bundled: { command: 'uvx', args: ['bundled==2.0.0'] } } });
  put(join(root, 'hooks', 'hooks.json'), { hooks: hooks(name) });
}

function writeUserConfig(): void {
  const claude = inHome('.claude');
  put(join(claude, 'CLAUDE.md'), '# Global rules\n\nPrefer the golden path.\n');
  put(join(claude, 'projects', '-golden-acme', 'memory', 'MEMORY.md'), '- [Layout](layout.md) - where things live\n');
  put(join(claude, 'projects', '-golden-acme', 'memory', 'layout.md'), md({ name: 'layout', description: 'Where things live', type: 'project' }, 'The golden source is in src/.\n'));
  skill(join(claude, 'skills'), 'now');
  skill(join(claude, 'skills'), 'dusty', 'Installed long ago and never used');
  agent(join(claude, 'agents'), 'Explore', { model: 'haiku' });
  agent(join(claude, 'agents'), 'idle');
  put(inHome('.claude.json'), {
    mcpServers: servers('cc'),
    projects: { '/golden/acme': { mcpServers: { scoped: { command: 'scoped-mcp' } } } },
    oauthAccount: { accessToken: 'plain-secret' },
  });
  put(join(claude, 'settings.json'), { hooks: hooks('cc'), enabledPlugins: { 'pl@market': true, 'off@market': false } });
  for (const name of ['pl', 'off']) plugin(join(claude, 'plugins', 'cache', 'market', name, '1.0.0'), name);
  put(join(claude, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: Object.fromEntries(['pl', 'off'].map((name) => [
      `${name}@market`,
      [{ scope: 'user', installPath: join(claude, 'plugins', 'cache', 'market', name, '1.0.0'), version: '1.0.0' }],
    ])),
  });

  skill(inHome('.agents', 'skills'), 'shared-skill');

  const codex = inHome('.codex');
  put(join(codex, 'AGENTS.md'), 'Codex rules.\n');
  put(join(codex, 'memories', 'MEMORY.md'), 'Codex remembers the golden path.\n');
  put(join(codex, 'memories', 'memory_summary.md'), 'A summary.\n');
  skill(join(codex, 'skills'), 'now');
  skill(join(codex, 'skills', '.system'), 'builtin');
  put(join(codex, 'agents', 'explorer.toml'), 'name = "explorer"\ndescription = "Explores"\nmodel = "gpt-5.4-mini"\n');
  put(join(codex, 'config.toml'), `[plugins."pl@market"]\nenabled = true\n${tomlServers('cx')}${tomlHooks('cx')}`);
  put(join(codex, 'hooks.json'), { hooks: hooks('cx') });
  plugin(join(codex, 'plugins', 'cache', 'market', 'pl', '1.0.0'), 'pl');

  const junie = inHome('.junie');
  put(join(junie, 'AGENTS.md'), 'Junie rules.\n');
  skill(join(junie, 'skills'), 'now');
  agent(join(junie, 'agents'), 'scout');
  put(join(junie, 'mcp', 'mcp.json'), { mcpServers: servers('jn') });
  put(join(junie, 'config.json'), { hooks: hooks('jn') });
  put(join(junie, 'extensions', 'extensions.json'), { market: { extensions: ['pl'] } });
  plugin(join(junie, 'extensions', 'market', 'pl'), 'pl');

  const pi = inHome('.pi', 'agent');
  skill(join(pi, 'skills'), 'now');
  agent(join(pi, 'agents'), 'scout');
  put(join(pi, 'mcp.json'), { mcpServers: servers('pi') });
  put(join(pi, 'settings.json'), { packages: ['npm:left-pad', { source: 'https://user:plain-secret@git.test/org/repo.git' }] });
  put(join(pi, 'extensions', 'local.ts'), 'export default {}\n');

  const opencode = inHome('.config', 'opencode');
  skill(join(opencode, 'skills'), 'now');
  agent(join(opencode, 'agents'), 'scout', { mode: 'subagent' });
  agent(join(opencode, 'agents'), 'main-only', { mode: 'primary' });
  put(join(opencode, 'opencode.json'), {
    mcp: { docs: { type: 'local', command: ['npx', '--api-key=plain-secret'] }, off: { type: 'remote', url: 'https://api.test/mcp', enabled: false } },
    plugin: ['some-plugin@1.2.3', 'git+https://user:plain-secret@github.test/o/p.git'],
    agent: { inline: { description: 'Defined in the config', mode: 'subagent' } },
  });

  const copilot = inHome('.copilot');
  put(join(copilot, 'copilot-instructions.md'), 'Copilot rules.\n');
  skill(join(copilot, 'skills'), 'now');
  put(join(copilot, 'agents', 'scout.agent.md'), md({ name: 'scout', description: 'Scouts' }));
  put(join(copilot, 'mcp-config.json'), { mcpServers: { 'team.docs': { command: 'team-docs' }, idle: { command: 'idle-mcp' } } });
  put(join(copilot, 'hooks', 'h.json'), { version: 1, hooks: { preToolUse: [{ type: 'command', bash: './cp.sh', timeoutSec: 5 }] } });
  plugin(join(copilot, 'installed-plugins', 'market', 'pl'), 'pl');

  const gemini = inHome('.gemini');
  put(join(gemini, 'GEMINI.md'), 'Gemini rules.\n');
  put(join(gemini, 'config', 'rules', 'style.md'), 'Write golden code.\n');
  skill(join(gemini, 'config', 'skills'), 'now');
  agent(join(gemini, 'config', 'agents'), 'scout');
  put(join(gemini, 'config', 'mcp_config.json'), { mcpServers: { docs: { command: 'npx' }, remote: { serverUrl: 'https://api.test/mcp?key=plain-secret' } } });
  put(join(gemini, 'config', 'hooks.json'), { guard: hooks('ag') });
  put(join(gemini, 'config', 'plugins', 'native', 'plugin.json'), { version: '1.0.0' });
  skill(join(gemini, 'config', 'plugins', 'native', 'skills'), 'native-skill');

  const grok = inHome('.grok');
  skill(join(grok, 'skills'), 'now');
  agent(join(grok, 'agents'), 'scout');
  put(join(grok, 'config.toml'), tomlServers('gk'));
  put(join(grok, 'hooks', 'h.json'), { hooks: hooks('gk') });
  plugin(join(grok, 'plugins', 'pl'), 'pl');

  const freehand = inHome('.freehand');
  skill(join(freehand, 'skills'), 'now');
  put(join(freehand, 'config.json'), {
    mcp_servers: { 'team.docs': { command: 'team-docs' }, remote: { url: 'https://api.test/mcp?key=plain-secret' } },
    hooks: { on_session_start: './fh-start.sh', pre_bash: { command: './fh-pre.sh', timeout_s: 5 } },
  });
}

function writeAtlasProject(): void {
  const dir = (...segments: string[]): string => join(atlasDir(), ...segments);
  for (const root of ['.claude', '.agents', '.opencode', '.pi', '.github', '.grok', '.junie', '.freehand']) {
    skill(dir(root, 'skills'), root === '.agents' ? 'atlas-skill' : `atlas-${root.slice(1)}`);
  }
  agent(dir('.claude', 'agents'), 'surveyor');
  put(dir('.codex', 'agents', 'atlas.toml'), 'name = "atlas-codex"\ndescription = "In the repository"\n');
  agent(dir('.opencode', 'agents'), 'surveyor', { mode: 'subagent' });
  agent(dir('.pi', 'agents'), 'atlas-pi');
  put(dir('.github', 'agents', 'atlas.agent.md'), md({ name: 'atlas-copilot', description: 'In the repository' }));
  agent(dir('.agents', 'agents'), 'atlas-antigravity');
  agent(dir('.grok', 'agents'), 'atlas-grok');
  agent(dir('.junie', 'agents'), 'atlas-junie');

  put(dir('.mcp.json'), { mcpServers: servers('repo') });
  put(dir('.claude', 'settings.json'), { hooks: hooks('repo'), enabledPlugins: { 'pl@market': true, 'gone@market': true } });
  put(dir('.codex', 'config.toml'), `[plugins."pl@market"]\nenabled = true\n${tomlServers('repo')}${tomlHooks('repo')}`);
  put(dir('opencode.json'), { mcp: { atlas: { type: 'local', command: ['atlas-mcp'] } }, plugin: ['atlas-plugin@3.0.0'], agent: { 'atlas-inline': { description: 'd', mode: 'subagent' } } });
  put(dir('.pi', 'mcp.json'), { mcpServers: servers('repo-pi') });
  put(dir('.pi', 'settings.json'), { packages: ['npm:atlas-pi'] });
  put(dir('.github', 'mcp.json'), { mcpServers: servers('repo-gh') });
  put(dir('.github', 'hooks', 'a.json'), { version: 1, hooks: { preToolUse: [{ type: 'command', bash: './gh.sh' }] } });
  put(dir('.github', 'copilot', 'settings.json'), { enabledPlugins: { 'pl@market': true } });
  put(dir('.agents', 'mcp_config.json'), { mcpServers: { atlas: { command: 'atlas-mcp' } } });
  put(dir('.agents', 'hooks.json'), { guard: hooks('repo-ag') });
  put(dir('.agents', 'plugins', 'kept', 'plugin.json'), { version: '1.0.0' });
  put(dir('.agents', 'plugins', 'kept', 'mcp_config.json'), { mcpServers: { kept: { command: 'kept-mcp' } } });
  put(dir('.grok', 'config.toml'), `${tomlServers('repo')}\n[plugins]\nenabled = ["pl"]\n`);
  put(dir('.grok', 'hooks', 'a.json'), { hooks: hooks('repo-gk') });
  plugin(dir('.grok', 'plugins', 'kept'), 'kept');
  put(dir('.junie', 'mcp', 'mcp.json'), { mcpServers: servers('repo-jn') });
  put(dir('.junie', 'extensions.json'), { market: { extensions: ['pl'] } });
}

export function writeHome(): void {
  writeUserConfig();
  writeAtlasProject();
}
