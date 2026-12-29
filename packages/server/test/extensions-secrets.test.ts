import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { connectors } from '../src/connectors/registry.js';
import { collectExtensions } from '../src/data/extensions/config.js';
import { buildSkillsResponse, collectInstalledSkills } from '../src/data/extensions/skills.js';
import { buildSubagentsResponse, collectInstalledSubagents } from '../src/data/extensions/subagents.js';
import { withSecurityChecks } from '../src/data/extensions/security/checks.js';
import type { ProjectRef } from '@claudescope/shared';
import {
  ALL_PROJECT_HOOK_FILES,
  ALL_PROJECT_MCP_FILES,
  ALL_PROJECT_PLUGIN_SOURCES,
  ALL_PROJECT_SUBAGENT_FILES,
  KEPT_PLUGINS,
  PROJECT_LOCATIONS,
} from './project-locations.js';
import { DERIVED_SOURCE_ENV, SANDBOXED_SOURCE_ENV } from './sandbox-env.js';

type Kind = 'mcpServers' | 'hooks' | 'plugins';

interface Ctx {
  root: string;
  secret: (label: string) => string;
  file: (path: string, content: string | object, opts?: { bundle?: boolean }) => string;
}

const ENV_VARS = [...Object.keys(SANDBOXED_SOURCE_ENV), ...DERIVED_SOURCE_ENV, 'CLAUDESCOPE_SECURITY_CHECKS'];

function bundle(ctx: Ctx, dir: string, tag: string): void {
  ctx.file(
    join(dir, '.mcp.json'),
    {
      mcpServers: {
        bundled: {
          command: 'npx',
          args: ['--token', ctx.secret(`${tag}bundletokenarg`)],
          env: { BUNDLE_KEY: ctx.secret(`${tag}bundleenv`) },
          headers: { 'X-Key': ctx.secret(`${tag}bundleheader`) },
        },
      },
    },
    { bundle: true },
  );
  ctx.file(
    join(dir, 'hooks', 'hooks.json'),
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: `curl -H "Authorization: Bearer ${ctx.secret(`${tag}bundlehook`)}" https://x.test` },
            ],
          },
        ],
      },
    },
    { bundle: true },
  );
}

function definition(ctx: Ctx, path: string, name: string): void {
  ctx.file(path, `---\nname: ${name}\ndescription: d\napiKey: ${ctx.secret(`${name}fm`)}\n---\n${ctx.secret(`${name}body`)}\n`, {
    bundle: true,
  });
}

function jsonServers(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    stdio: {
      type: 'stdio',
      command: 'npx',
      args: [
        '--token',
        ctx.secret(`${tag}flagtoken`),
        `--api-key=${ctx.secret(`${tag}flagapikey`)}`,
        `helper==${ctx.secret(`${tag}pinvalue`)}`,
        `postgresql://user:${ctx.secret(`${tag}pgpass`)}@db.test/app`,
      ],
      env: { API_KEY: ctx.secret(`${tag}envvalue`) },
    },
    remote: {
      type: 'http',
      url: `https://user:${ctx.secret(`${tag}userinfo`)}@api.test/v1?key=${ctx.secret(`${tag}query`)}`,
      headers: { Authorization: `Bearer ${ctx.secret(`${tag}headerbearer`)}` },
    },
    webhook: {
      type: 'sse',
      url: `https://hooks.test/services/${ctx.secret(`${tag}pathtoken`)}`,
    },
  };
}

function claudeHooks(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    PreToolUse: [
      {
        matcher: 'Bash',
        hooks: [
          { type: 'command', command: `curl -H "Authorization: Bearer ${ctx.secret(`${tag}hookbearer`)}" https://x.test` },
          { type: 'command', command: `TOKEN=${ctx.secret(`${tag}hookprefix`)} ./run.sh` },
          { type: 'http', url: `https://hooks.test/${ctx.secret(`${tag}hookurlpath`)}?k=${ctx.secret(`${tag}hookurlquery`)}` },
        ],
      },
    ],
  };
}

function tomlServers(ctx: Ctx, tag: string): string {
  return `
[mcp_servers.local]
command = "npx"
args = ["--token", "${ctx.secret(`${tag}tomlflag`)}", "--api-key=${ctx.secret(`${tag}tomlapikey`)}", "postgresql://u:${ctx.secret(`${tag}tomlpg`)}@db.test/app"]

[mcp_servers.local.env]
API_KEY = "${ctx.secret(`${tag}tomlenv`)}"

[mcp_servers.remote]
url = "https://user:${ctx.secret(`${tag}tomluserinfo`)}@api.test/x/${ctx.secret(`${tag}tomlpath`)}?key=${ctx.secret(`${tag}tomlquery`)}"
bearer_token_env_var = "REMOTE_TOKEN"

[mcp_servers.remote.http_headers]
X-Api-Key = "${ctx.secret(`${tag}tomlheader`)}"
`;
}

function opencodeServers(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    local: {
      type: 'local',
      command: ['npx', '--token', ctx.secret(`${tag}argtoken`), `--api-key=${ctx.secret(`${tag}apikey`)}`],
      environment: { API_KEY: ctx.secret(`${tag}env`) },
    },
    remote: {
      type: 'remote',
      url: `https://api.test/${ctx.secret(`${tag}path`)}?key=${ctx.secret(`${tag}query`)}`,
      headers: { Authorization: `Bearer ${ctx.secret(`${tag}header`)}` },
      oauth: { clientId: ctx.secret(`${tag}clientid`), clientSecret: ctx.secret(`${tag}clientsecret`) },
    },
  };
}

function antigravityServers(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    local: {
      command: 'npx',
      args: ['--token', ctx.secret(`${tag}flagtoken`)],
      env: { API_KEY: ctx.secret(`${tag}envvalue`) },
    },
    remote: {
      serverUrl: `https://user:${ctx.secret(`${tag}userinfo`)}@api.test/mcp?key=${ctx.secret(`${tag}query`)}`,
      headers: { Authorization: `Bearer ${ctx.secret(`${tag}headerbearer`)}` },
    },
  };
}

function antigravityHookFile(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    guard: claudeHooks(ctx, `${tag}group`),
    flat: {
      enabled: false,
      Stop: [{ command: `TOKEN=${ctx.secret(`${tag}flatprefix`)} ./stop.sh --password ${ctx.secret(`${tag}flatflag`)}` }],
    },
  };
}

const PROJECT_MCP_CONTENT: Record<string, (ctx: Ctx, tag: string) => string | object> = {
  '.mcp.json': (ctx, tag) => ({ mcpServers: jsonServers(ctx, tag) }),
  '.github/mcp.json': (ctx, tag) => ({ mcpServers: jsonServers(ctx, tag) }),
  '.cursor/mcp.json': (ctx, tag) => ({ mcpServers: jsonServers(ctx, tag) }),
  '.pi/mcp.json': (ctx, tag) => ({ mcpServers: jsonServers(ctx, tag) }),
  '.junie/mcp/mcp.json': (ctx, tag) => ({ mcpServers: jsonServers(ctx, tag) }),
  '.agents/mcp_config.json': (ctx, tag) => ({ mcpServers: antigravityServers(ctx, tag) }),
  '.codex/config.toml': (ctx, tag) => `${tomlServers(ctx, tag)}${tomlHooksAndPlugins(ctx, tag)}`,
  '.grok/config.toml': (ctx, tag) =>
    `${tomlServers(ctx, tag)}\n[plugins]\nenabled = ["gone", "kept", "https://u:${ctx.secret(`${tag}pluginname`)}@git.test/p"]\ndisabled = ["pl"]
paths = ["tools/grok-registered", "gone/${ctx.secret(`${tag}pluginpath`)}", "/outside/${ctx.secret(`${tag}pluginoutside`)}"]\n`,
  'opencode.json': opencodeConfig,
  'opencode.jsonc': (ctx, tag) => `// team config\n${JSON.stringify(opencodeConfig(ctx, tag))}`,
  '.opencode/opencode.json': (ctx, tag) => ({
    ...opencodeConfig(ctx, tag),
    mcp: { timeout: { startup: 5 }, servers: opencodeServers(ctx, tag) },
  }),
  '.opencode/opencode.jsonc': (ctx, tag) => `// team config\n${JSON.stringify(opencodeConfig(ctx, tag))}`,
};

function tomlHooksAndPlugins(ctx: Ctx, tag: string): string {
  return `
[plugins."pl@mk"]
enabled = true
token = "${ctx.secret(`${tag}plugintoken`)}"
[plugins."https://u:${ctx.secret(`${tag}pluginkey`)}@git.test/p"]
enabled = true

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "TOKEN=${ctx.secret(`${tag}hookprefix`)} ./stop.sh --password ${ctx.secret(`${tag}hookflag`)}"
`;
}

function opencodeV2Agents(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    [`v2-agent-${tag}`]: {
      description: 'd',
      system: ctx.secret(`${tag}system`),
      model: { providerID: 'p', model: 'm', variant: 'v', apiKey: ctx.secret(`${tag}modelkey`) },
      options: { apiKey: ctx.secret(`${tag}v2option`) },
      request: { headers: { Authorization: `Bearer ${ctx.secret(`${tag}reqheader`)}` }, body: { key: ctx.secret(`${tag}reqbody`) } },
    },
  };
}

function opencodeConfig(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    mcp: opencodeServers(ctx, tag),
    agent: {
      [`agent-${tag}`]: { description: 'd', prompt: ctx.secret(`${tag}prompt`), options: { apiKey: ctx.secret(`${tag}option`) } },
    },
    agents: opencodeV2Agents(ctx, tag),
    plugin: [`git+https://user:${ctx.secret(`${tag}spec`)}@git.test/o/p.git`, ['tuple', { key: ctx.secret(`${tag}tuple`) }]],
  };
}

function flatHooks(ctx: Ctx, tag: string): Record<string, unknown> {
  return {
    preToolUse: [
      { type: 'command', bash: `TOKEN=${ctx.secret(`${tag}bash`)} ./run.sh`, env: { K: ctx.secret(`${tag}hookenv`) } },
      { type: 'http', url: `https://hooks.test/${ctx.secret(`${tag}hookurl`)}`, headers: { A: ctx.secret(`${tag}hookheader`) } },
    ],
  };
}

function projectFileContent(ctx: Ctx, rel: string, tag: string): string | object {
  if (rel.endsWith('.md')) {
    const inline = `hooks: { Stop: "${ctx.secret(`${tag}fmhook`)}" }\nmcpServers: "${ctx.secret(`${tag}fmmcp`)}"`;
    return `---\nname: agent-${tag}\ndescription: d\n${inline}\n---\n${ctx.secret(`${tag}body`)}\n`;
  }
  if (rel.endsWith('.toml')) {
    return `name = "agent-${tag}"\ndeveloper_instructions = "${ctx.secret(`${tag}prompt`)}"\n${tomlServers(ctx, tag)}`;
  }
  if (rel === '.agents/hooks.json') return antigravityHookFile(ctx, tag);
  if (rel.endsWith('.pi/settings.json')) {
    return { packages: [`git:https://user:${ctx.secret(`${tag}pkg`)}@git.test/o/r`, { source: `https://${ctx.secret(`${tag}obj`)}@git.test/o` }] };
  }
  if (rel.endsWith('.junie/extensions.json')) {
    const url = `https://u:${ctx.secret(`${tag}market`)}@git.test/m`;
    return { mk: { extensions: ['pl', `https://u:${ctx.secret(`${tag}ext`)}@git.test/x`] }, [url]: { extensions: ['pl'] } };
  }
  if (!rel.endsWith('.json')) return 'export default {}';
  return {
    hooks: rel.includes('.github/') ? flatHooks(ctx, tag) : claudeHooks(ctx, tag),
    enabledPlugins: { 'pl@mk': true, [`https://u:${ctx.secret(`${tag}plugin`)}@git.test/p`]: true },
    env: { API_KEY: ctx.secret(`${tag}settingsenv`) },
    extraKnownMarketplaces: { mk: { source: { url: `https://u:${ctx.secret(`${tag}marketplace`)}@git.test/m` } } },
  };
}

function antigravityPlugin(ctx: Ctx, dir: string, tag: string): void {
  const manifest = { version: '1.0.0', settings: { apiKey: ctx.secret(`${tag}manifest`) } };
  ctx.file(join(dir, 'plugin.json'), manifest, { bundle: true });
  ctx.file(join(dir, 'mcp_config.json'), { mcpServers: antigravityServers(ctx, tag) }, { bundle: true });
  ctx.file(join(dir, 'hooks.json'), antigravityHookFile(ctx, tag), { bundle: true });
}

const PROJECT_KIND_FILES = [
  ...new Set([...ALL_PROJECT_SUBAGENT_FILES, ...ALL_PROJECT_HOOK_FILES, ...ALL_PROJECT_PLUGIN_SOURCES]),
].filter((rel) => !KEPT_PLUGINS.some((dir) => rel.startsWith(dir)) && !ALL_PROJECT_MCP_FILES.includes(rel));

interface AgentFixture {
  supports: Record<Kind, boolean>;
  env: (root: string) => Record<string, string>;
  build: (ctx: Ctx) => void;
}

const AGENTS: Record<string, AgentFixture> = {
  'claude-code': {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({ CLAUDE_PROJECTS_DIR: join(r, 'claude', 'projects') }),
    build: (ctx) => {
      const home = join(ctx.root, 'claude');
      ctx.file(join(home, 'projects', '.keep'), '', { bundle: true });
      ctx.file(join(home, '.claude.json'), {
        mcpServers: jsonServers(ctx, 'cc'),
        projects: {
          '/work/proj': {
            mcpServers: {
              scoped: {
                type: 'http',
                url: `https://api.test/${ctx.secret('ccprojpath')}`,
                headers: { 'X-Key': ctx.secret('ccprojheader') },
                env: { K: ctx.secret('ccprojenv') },
              },
            },
            history: [{ display: ctx.secret('cchistory') }],
          },
        },
        oauthAccount: { emailAddress: 'a@b.test', accessToken: ctx.secret('ccoauth') },
        customApiKeyResponses: { approved: [ctx.secret('ccapikeyresp')] },
        userID: ctx.secret('ccuserid'),
      });
      ctx.file(join(home, 'settings.json'), { hooks: claudeHooks(ctx, 'cc'), enabledPlugins: { 'pl@mk': true } });
      const installPath = join(home, 'plugins', 'cache', 'mk', 'pl', '1.0');
      bundle(ctx, installPath, 'cc');
      ctx.file(join(home, 'plugins', 'installed_plugins.json'), {
        version: 2,
        plugins: { 'pl@mk': [{ scope: 'user', installPath, version: '1.0' }] },
      });
    },
  },
  codex: {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({ CODEX_SESSIONS_DIR: join(r, 'codex', 'sessions') }),
    build: (ctx) => {
      const home = join(ctx.root, 'codex');
      ctx.file(
        join(home, 'config.toml'),
        `${tomlServers(ctx, 'cx')}
[[hooks.Stop]]
matcher = "x"

[[hooks.Stop.hooks]]
type = "command"
command = "TOKEN=${ctx.secret('cxhookprefix')} ./stop.sh --password ${ctx.secret('cxhookflag')}"
`,
      );
      ctx.file(join(home, 'hooks.json'), { hooks: claudeHooks(ctx, 'cxjson') });
      bundle(ctx, join(home, 'plugins', 'cache', 'mk', 'pl', '1.0'), 'cx');
    },
  },
  junie: {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({ JUNIE_SESSIONS_DIR: join(r, 'junie', 'sessions') }),
    build: (ctx) => {
      const home = join(ctx.root, 'junie');
      ctx.file(join(home, 'mcp', 'mcp.json'), { mcpServers: jsonServers(ctx, 'jn') });
      ctx.file(join(home, 'config.json'), { hooks: claudeHooks(ctx, 'jn') });
      ctx.file(join(home, 'extensions', 'extensions.json'), { mk: { extensions: ['pl'] } });
      bundle(ctx, join(home, 'extensions', 'mk', 'pl'), 'jn');
    },
  },
  copilot: {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({ COPILOT_SESSIONS_DIR: join(r, 'copilot', 'session-state') }),
    build: (ctx) => {
      const home = join(ctx.root, 'copilot');
      ctx.file(join(home, 'mcp-config.json'), { mcpServers: jsonServers(ctx, 'cp') });
      const copilotHooks = (tag: string) => ({
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: 'command',
              bash: `curl -H "Authorization: Bearer ${ctx.secret(`${tag}bearer`)}" https://x.test`,
              env: { HOOK_KEY: ctx.secret(`${tag}env`) },
              timeoutSec: 5,
            },
            {
              type: 'http',
              url: `https://hooks.test/${ctx.secret(`${tag}urlpath`)}`,
              headers: { Authorization: ctx.secret(`${tag}headers`) },
            },
            { type: 'command', command: `TOKEN=${ctx.secret(`${tag}prefix`)} ./run.sh` },
          ],
        },
      });
      ctx.file(join(home, 'hooks', 'h.json'), copilotHooks('cphookfile'));
      ctx.file(join(home, 'settings.json'), { hooks: copilotHooks('cphooksettings').hooks });
      bundle(ctx, join(home, 'installed-plugins', 'mk', 'pl'), 'cp');
      bundle(ctx, join(home, 'installed-plugins', '_direct', 'dpl'), 'cpd');
    },
  },
  grok: {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({ GROK_SESSIONS_DIR: join(r, 'grok', 'sessions') }),
    build: (ctx) => {
      const home = join(ctx.root, 'grok');
      const extra = join(ctx.root, 'grok-extra', 'configured');
      ctx.file(join(home, 'config.toml'), `${tomlServers(ctx, 'gk')}\n[plugins]\npaths = [${JSON.stringify(extra)}]\n`);
      bundle(ctx, extra, 'gkpath');
      const installed = join(home, 'installed-plugins', 'repo-1');
      ctx.file(join(home, 'installed-plugins', 'registry.json'), {
        version: 1,
        repos: {
          'repo-1': {
            path: installed,
            source: `https://u:${ctx.secret('gkregsource')}@git.test/p`,
            plugins: { installed: { version: '1.0.0', subdir: 'plugins/installed', token: ctx.secret('gkregtoken') } },
          },
        },
      });
      bundle(ctx, join(installed, 'plugins', 'installed'), 'gkinst');
      ctx.file(join(home, 'hooks', 'h.json'), { hooks: claudeHooks(ctx, 'gk') });
      const fromClaude = Object.entries(jsonServers(ctx, 'gkcc')).map(([name, server]) => [`claude-${name}`, server]);
      ctx.file(join(ctx.root, '.claude.json'), {
        mcpServers: Object.fromEntries(fromClaude),
        projects: {
          [`/work/${ctx.secret('gkccprojpath')}`]: {
            mcpServers: { [ctx.secret('gkccprojname')]: { command: ctx.secret('gkccprojcommand') } },
            history: [{ display: ctx.secret('gkcchistory') }],
          },
        },
        oauthAccount: { emailAddress: ctx.secret('gkccemail'), accessToken: ctx.secret('gkccoauth') },
        customApiKeyResponses: { approved: [ctx.secret('gkccapikeyresp')] },
        userID: ctx.secret('gkccuserid'),
      });
      const fromCursor = Object.entries(jsonServers(ctx, 'gkcu')).map(([name, server]) => [`cursor-${name}`, server]);
      ctx.file(join(ctx.root, '.cursor', 'mcp.json'), {
        mcpServers: Object.fromEntries(fromCursor),
        [ctx.secret('gkcukey')]: { token: ctx.secret('gkcuother') },
      });
      bundle(ctx, join(home, 'plugins', 'pl'), 'gk');
      const manifest = { name: 'inline', version: '1.0.0', userConfig: { apiKey: ctx.secret('gkinmanifest') } };
      ctx.file(
        join(home, 'plugins', 'inline', '.grok-plugin', 'plugin.json'),
        { ...manifest, mcpServers: jsonServers(ctx, 'gkin'), hooks: claudeHooks(ctx, 'gkin') },
        { bundle: true },
      );
      for (const [file, list] of [['managed_config', 'enabled'], ['requirements', 'disabled']] as const) {
        const name = `https://u:${ctx.secret(`gk${file}name`)}@git.test/p`;
        ctx.file(join(home, `${file}.toml`), `token = "${ctx.secret(`gk${file}`)}"\n[plugins]\n${list} = [${JSON.stringify(name)}]\n`);
      }

      const claude = join(ctx.root, '.claude');
      const market = join(ctx.root, 'grok-market');
      const installPath = join(claude, 'plugins', 'cache', 'mk', 'install-pl', '1.0.0');
      const secretKey = (label: string) => `https://u:${ctx.secret(label)}@git.test/p@mk`;
      ctx.file(join(claude, 'settings.json'), {
        enabledPlugins: { 'market-pl@mk': true, [secretKey('gkclswitch')]: true },
        env: { API_KEY: ctx.secret('gkclenv') },
        apiKeyHelper: `echo ${ctx.secret('gkclhelper')}`,
        hooks: claudeHooks(ctx, 'gkclsettings'),
      });
      ctx.file(join(claude, 'plugins', 'known_marketplaces.json'), {
        mk: {
          source: { source: 'github', repo: `https://u:${ctx.secret('gkclrepo')}@github.test/o/r`, token: ctx.secret('gkclsource') },
          installLocation: market,
          auth: ctx.secret('gkclauth'),
        },
      });
      ctx.file(join(claude, 'plugins', 'installed_plugins.json'), {
        version: 2,
        plugins: {
          'install-pl@mk': [{ scope: 'user', installPath, version: '1.0.0', token: ctx.secret('gkclinstall') }],
          [secretKey('gkclinstallkey')]: [{ scope: 'user', installPath, version: '1.0.0' }],
        },
      });
      const marketPlugin = join(market, 'plugins', 'market-pl');
      bundle(ctx, marketPlugin, 'gkclmarket');
      bundle(ctx, installPath, 'gkclinstalled');
      ctx.file(
        join(marketPlugin, '.claude-plugin', 'plugin.json'),
        { name: 'market-pl', repository: `https://u:${ctx.secret('gkclmanifest')}@git.test/p` },
        { bundle: true },
      );
      definition(ctx, join(marketPlugin, 'skills', 'market-skill', 'SKILL.md'), 'market-skill');
      definition(ctx, join(marketPlugin, 'commands', 'market-command.md'), 'market-command');
      definition(ctx, join(marketPlugin, 'agents', 'market-agent.md'), 'market-agent');
    },
  },
  opencode: {
    supports: { mcpServers: true, hooks: false, plugins: true },
    env: (r) => ({
      OPENCODE_CONFIG_DIR: join(r, 'opencode-config'),
      OPENCODE_DATA_DIR: join(r, 'opencode-data'),
      OPENCODE_DB_PATH: join(r, 'opencode-data', 'opencode.db'),
    }),
    build: (ctx) => {
      const dir = join(ctx.root, 'opencode-config');
      ctx.file(join(dir, 'opencode.json'), {
        mcp: opencodeServers(ctx, 'oc'),
        agents: opencodeV2Agents(ctx, 'oc'),
        plugin: [
          'some-plugin@1.2.3',
          `git+https://user:${ctx.secret('ocspecpw')}@github.test/o/p.git`,
          `https://${ctx.secret('ocspectok')}@pkgs.test/p.tgz`,
          [`https://${ctx.secret('ocpairtok')}@pkgs.test/pair.tgz`, { apiKey: ctx.secret('ocpairoption') }],
        ],
      });
      ctx.file(join(dir, 'opencode.jsonc'), {
        mcp: { timeout: { startup: 5 }, servers: opencodeServers(ctx, 'ocv2') },
        plugins: [
          `https://${ctx.secret('ocv2spectok')}@pkgs.test/v2.tgz`,
          { package: `https://${ctx.secret('ocv2pkgtok')}@pkgs.test/obj.tgz`, options: { apiKey: ctx.secret('ocv2option') } },
        ],
      });
      ctx.file(join(dir, 'plugins', 'local.ts'), 'export default {}');
    },
  },
  pi: {
    supports: { mcpServers: true, hooks: false, plugins: true },
    env: (r) => ({ PI_SESSIONS_DIR: join(r, 'pi', 'sessions') }),
    build: (ctx) => {
      const home = join(ctx.root, 'pi');
      ctx.file(join(home, 'mcp.json'), { mcpServers: jsonServers(ctx, 'pi') });
      ctx.file(join(home, 'settings.json'), {
        packages: [
          `git:https://user:${ctx.secret('pigit')}@git.test/org/repo`,
          { source: `https://user:${ctx.secret('piobj')}@git.test/org/other.git` },
          'npm:left-pad',
        ],
      });
      ctx.file(join(home, 'extensions', 'local.ts'), 'export default {}', { bundle: true });
    },
  },
  antigravity: {
    supports: { mcpServers: true, hooks: true, plugins: true },
    env: (r) => ({
      ANTIGRAVITY_CLI_DIR: join(r, 'gemini', 'antigravity-cli'),
      ANTIGRAVITY_DIR: join(r, 'gemini', 'antigravity'),
    }),
    build: (ctx) => {
      mkdirSync(join(ctx.root, 'gemini', 'antigravity-cli'), { recursive: true });
      mkdirSync(join(ctx.root, 'gemini', 'antigravity'), { recursive: true });
      ctx.file(join(ctx.root, 'gemini', 'config', 'mcp_config.json'), {
        mcpServers: antigravityServers(ctx, 'ag'),
      });
      ctx.file(join(ctx.root, 'gemini', 'config', 'hooks.json'), antigravityHookFile(ctx, 'ag'));
      const plugin = (name: string, files: Record<string, object>): void => {
        for (const [rel, content] of Object.entries(files)) {
          ctx.file(join(ctx.root, 'gemini', 'config', 'plugins', name, rel), content, { bundle: true });
        }
      };
      plugin('native', {
        'plugin.json': { version: '1.0.0', settings: { apiKey: ctx.secret('agmanifest') } },
        'mcp_config.json': { mcpServers: antigravityServers(ctx, 'agnative') },
        'hooks.json': antigravityHookFile(ctx, 'agnative'),
      });
      const registered = join(ctx.root, 'registered');
      antigravityPlugin(ctx, join(registered, 'regplugin'), 'agreg');
      definition(ctx, join(registered, 'regplugin', 'skills', 'regpluginskill', 'SKILL.md'), 'regpluginskill');
      definition(ctx, join(registered, 'regplugin', 'agents', 'regpluginagent.md'), 'regpluginagent');
      definition(ctx, join(registered, 'regskill', 'SKILL.md'), 'regskill');
      for (const [file, item] of [['plugins.json', 'regplugin'], ['skills.json', 'regskill']] as const) {
        ctx.file(join(ctx.root, 'gemini', 'config', file), {
          entries: [{ path: join(registered, item), token: ctx.secret(`${item}entry`) }],
          exclude: [ctx.secret(`${item}exclude`)],
          auth: ctx.secret(`${item}auth`),
        });
      }
      plugin('portable', {
        'plugin.json': { $schema: 'https://agent-plugins.org/schemas/plugin.json' },
        'mcp.json': { mcpServers: jsonServers(ctx, 'agportable') },
        'hooks.json': {
          hooks: {
            Stop: [
              {
                command: `TOKEN=${ctx.secret('agportableprefix')} node`,
                args: [
                  '--token',
                  ctx.secret('agportableflag'),
                  `--api-key=${ctx.secret('agportableapikey')}`,
                  '-H',
                  `Authorization: Bearer ${ctx.secret('agportablebearer')}`,
                  `https://hooks.test/${ctx.secret('agportablepath')}?k=${ctx.secret('agportablequery')}`,
                ],
              },
            ],
          },
        },
      });
    },
  },
  freehand: {
    supports: { mcpServers: true, hooks: true, plugins: false },
    env: (r) => ({ FREEHAND_SESSIONS_DIR: join(r, 'freehand', 'sessions') }),
    build: (ctx) => {
      const home = join(ctx.root, 'freehand');
      mkdirSync(join(home, 'sessions'), { recursive: true });
      ctx.file(join(home, 'config.json'), {
        mcp_servers: {
          local: {
            command: 'npx',
            args: ['--token', ctx.secret('fhflagtoken'), `--api-key=${ctx.secret('fhflagapikey')}`],
            env: { API_KEY: ctx.secret('fhenvvalue') },
          },
          remote: {
            url: `https://user:${ctx.secret('fhuserinfo')}@api.test/v1?key=${ctx.secret('fhquery')}`,
            headers: { Authorization: `Bearer ${ctx.secret('fhheaderbearer')}` },
          },
        },
        hooks: {
          on_session_start: `curl -H "Authorization: Bearer ${ctx.secret('fhhookstring')}" https://x.test`,
          pre_bash: { command: `TOKEN=${ctx.secret('fhhookobject')} ./pre.sh`, timeout_s: 5 },
          post_turn: [
            `./notify.sh --password ${ctx.secret('fhhooklist')}`,
            { command: `curl -H "Authorization: Bearer ${ctx.secret('fhhooklistobj')}" https://x.test` },
          ],
        },
      });
    },
  },
};

const KINDS: Kind[] = ['mcpServers', 'hooks', 'plugins'];

let work: string;
let saved: Record<string, string | undefined>;
let configFiles: string[];
let secrets: string[];

function makeCtx(root: string): Ctx {
  return {
    root,
    secret: (label) => {
      const value = `sek${secrets.length}${label}Zx9Qv4Wm`;
      secrets.push(value);
      return value;
    },
    file: (path, content, opts) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
      if (!opts?.bundle) configFiles.push(path);
      return path;
    },
  };
}

function pointEnvAt(root: string): void {
  for (const a of Object.values(AGENTS)) Object.assign(process.env, a.env(root));
}

const projects = (): ProjectRef[] => [{ id: 'repo', cwd: join(work, 'repo'), displayName: 'repo' }];

function buildFixture(): Ctx {
  const ctx = makeCtx(work);
  pointEnvAt(work);
  for (const a of Object.values(AGENTS)) a.build(ctx);
  ALL_PROJECT_MCP_FILES.forEach((rel, i) => {
    ctx.file(join(work, 'repo', rel), PROJECT_MCP_CONTENT[rel]!(ctx, `repo${i}`));
  });
  PROJECT_KIND_FILES.forEach((rel, i) => {
    ctx.file(join(work, 'repo', rel), projectFileContent(ctx, rel, `kind${i}`));
  });
  bundle(ctx, join(work, 'repo', '.grok/plugins/kept'), 'gkept');
  bundle(ctx, join(work, 'repo', '.claude/plugins/also-kept'), 'gclaude');
  bundle(ctx, join(work, 'repo', 'tools/grok-registered'), 'gpaths');
  definition(ctx, join(work, 'repo', '.grok/plugins/kept/skills/kept-skill/SKILL.md'), 'kept-skill');
  antigravityPlugin(ctx, join(work, 'repo', '.agents/plugins/kept'), 'akept');
  antigravityPlugin(ctx, join(work, 'repo', 'tools/registered'), 'areg');
  ctx.file(join(work, 'repo', '.agents/plugins.json'), {
    entries: [{ path: 'tools/registered', token: ctx.secret('aregentry') }, { path: `gone/${ctx.secret('aregpath')}` }],
    exclude: [ctx.secret('aregexclude')],
    auth: ctx.secret('aregauth'),
  });
  return ctx;
}

function agent(res: ReturnType<typeof collectExtensions>, id: string) {
  const a = res.agents.find((x) => x.connectorId === id);
  if (!a) throw new Error(`agent ${id} missing from the response`);
  return a;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'claudescope-ext-secrets-'));
  saved = Object.fromEntries(ENV_VARS.map((k) => [k, process.env[k]]));
  configFiles = [];
  secrets = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(work, { recursive: true, force: true });
});

describe('extensions never leak secrets', () => {
  it('serializes none of the planted secrets, and the fixture is not vacuous', () => {
    buildFixture();
    const res = collectExtensions(projects());

    for (const [id, fx] of Object.entries(AGENTS)) {
      const a = agent(res, id);
      for (const kind of KINDS) {
        if (fx.supports[kind]) expect(a[kind]?.length, `${id} ${kind}`).toBeGreaterThan(0);
      }
    }
    for (const [id, { mcpFiles }] of Object.entries(PROJECT_LOCATIONS)) {
      const sources = new Set((agent(res, id).mcpServers ?? []).map((s) => s.sourcePath));
      for (const rel of mcpFiles) expect(sources, `${id} ${rel}`).toContain(join(work, 'repo', rel));
    }
    const cc = agent(res, 'claude-code');
    expect(cc.mcpServers!.some((s) => s.scope === 'project' && s.project === '/work/proj')).toBe(true);
    for (const id of ['claude-code', 'codex', 'junie', 'copilot', 'grok', 'antigravity']) {
      const a = agent(res, id);
      expect(a.mcpServers!.some((s) => s.scope === 'plugin'), `${id} bundled mcp`).toBe(true);
      expect(a.hooks!.some((h) => h.scope === 'plugin'), `${id} bundled hook`).toBe(true);
      expect(a.plugins!.some((p) => p.kind === 'bundle'), `${id} bundle plugin`).toBe(true);
    }
    expect(agent(res, 'pi').plugins!.some((p) => p.kind === 'package')).toBe(true);
    const grokUser = agent(res, 'grok').mcpServers!.filter((s) => s.sourcePath === join(work, '.claude.json'));
    expect(grokUser.map((s) => s.name)).toEqual(['claude-remote', 'claude-stdio', 'claude-webhook']);
    const grokCursor = agent(res, 'grok').mcpServers!.filter((s) => s.sourcePath === join(work, '.cursor', 'mcp.json'));
    expect(grokCursor.map((s) => s.name)).toEqual(['cursor-remote', 'cursor-stdio', 'cursor-webhook']);
    for (const name of ['installed', 'configured', 'inline', 'market-pl', 'install-pl', 'also-kept', 'grok-registered']) {
      const grok = agent(res, 'grok');
      expect(grok.plugins!.some((p) => p.name === name), `grok plugin ${name}`).toBe(true);
      expect(grok.mcpServers!.some((s) => s.plugin?.name === name), `grok ${name} server`).toBe(true);
      expect(grok.hooks!.some((h) => h.plugin?.name === name), `grok ${name} hook`).toBe(true);
    }
    const antigravity = agent(res, 'antigravity');
    for (const kind of ['mcpServers', 'hooks'] as const) {
      expect(antigravity[kind]!.some((e) => e.plugin?.name === 'regplugin'), `registered plugin ${kind}`).toBe(true);
    }

    const body = JSON.stringify(res);
    expect(secrets.length).toBeGreaterThan(140);
    expect(secrets.filter((s) => body.includes(s))).toEqual([]);
  });

  it('serializes none of them in the security checks either', () => {
    buildFixture();
    process.env.CLAUDESCOPE_SECURITY_CHECKS = '1';
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    const res = withSecurityChecks(collectExtensions(projects()));

    const servers = res.agents.flatMap((a) => a.mcpServers ?? []);
    expect(servers.length).toBeGreaterThan(0);
    expect(servers.filter((s) => !s.check)).toEqual([]);
    const body = JSON.stringify(res);
    expect(secrets.filter((s) => body.includes(s))).toEqual([]);
  });
});

describe('home subagents and skills never leak secrets', () => {
  it('yields a row from every planted definition, none of them with a planted secret', () => {
    buildFixture();
    const infos = connectors.map((c) => ({ id: c.id, label: c.label, supported: true }));
    const subagents = buildSubagentsResponse(infos, collectInstalledSubagents(), new Map());
    const skills = buildSkillsResponse(infos, collectInstalledSkills(), new Map());

    const defined = subagents.agents.flatMap((a) => a.subagents.map((s) => [a.connectorId, s.name, s.model]));
    expect(defined.sort()).toEqual([
      ['antigravity', 'regpluginagent', undefined],
      ['grok', 'market-pl:market-agent', undefined],
      ['opencode', 'v2-agent-oc', 'p/m#v'],
    ]);
    const installed = skills.agents.flatMap((a) => a.skills.map((s) => [a.connectorId, s.name]));
    expect(installed.sort()).toEqual([
      ['antigravity', 'regplugin:regpluginskill'],
      ['antigravity', 'regskill'],
      ['grok', 'market-pl:market-command'],
      ['grok', 'market-pl:market-skill'],
    ]);
    const body = JSON.stringify([subagents, skills]);
    expect(secrets.filter((s) => body.includes(s))).toEqual([]);
  });
});

describe('repository subagents, hooks and plugins never leak secrets', () => {
  it('yields a row from every new source, none of them with a planted secret', () => {
    buildFixture();
    const res = collectExtensions(projects());
    const repo = join(work, 'repo');
    const subagents = connectors.map((c) => ({ id: c.id, rows: c.projectSubagents?.(repo) ?? [] }));

    for (const [id, { subagentFiles = [], hookFiles = [], pluginSources = [] }] of Object.entries(PROJECT_LOCATIONS)) {
      const a = agent(res, id);
      const defined = new Set(subagents.find((s) => s.id === id)!.rows.map((e) => e.path));
      const hooks = new Set((a.hooks ?? []).filter((h) => h.projectRef).map((h) => h.sourcePath));
      const plugins = new Set((a.plugins ?? []).filter((p) => p.projectRef).map((p) => p.sourcePath));
      expect([...defined].sort(), `${id} subagents`).toEqual(subagentFiles.map((rel) => join(repo, rel)).sort());
      expect([...hooks].sort(), `${id} hooks`).toEqual(hookFiles.map((rel) => join(repo, rel)).sort());
      // Copilot merges the same plugin id from four files into the row of the last one.
      if (id !== 'copilot' && id !== 'claude-code') {
        expect([...plugins].sort(), `${id} plugins`).toEqual(pluginSources.map((rel) => join(repo, rel)).sort());
      } else expect(plugins.size, `${id} plugins`).toBe(1);
    }
    const v2 = subagents.find((s) => s.id === 'opencode')!.rows.filter((e) => e.name.startsWith('v2-agent-'));
    expect(new Set(v2.map((e) => e.path)).size).toBe(ALL_PROJECT_MCP_FILES.filter((rel) => rel.includes('opencode.json')).length);

    const grokSkills = connectors.find((c) => c.id === 'grok')!.projectSkills!(repo);
    expect(grokSkills.map((s) => s.name)).toEqual(['kept:kept-skill']);

    const body = JSON.stringify([res, subagents, grokSkills]);
    expect(secrets.length).toBeGreaterThan(300);
    expect(secrets.filter((s) => body.includes(s))).toEqual([]);
  });
});

describe('extensions registry conformance', () => {
  it('has a fixture for every connector and no stale ones', () => {
    expect(connectors.map((c) => c.id).sort()).toEqual(Object.keys(AGENTS).sort());
  });

  it('reports each kind as supported (array) or unsupported (null) exactly as expected', () => {
    buildFixture();
    const res = collectExtensions(projects());
    for (const c of connectors) {
      const a = agent(res, c.id);
      for (const kind of KINDS) {
        const supported = AGENTS[c.id]!.supports[kind];
        expect(a[kind] === null, `${c.id} ${kind}`).toBe(!supported);
        expect(typeof c[kind] === 'function', `${c.id}.${kind}() declared`).toBe(supported);
      }
    }
  });
});

describe('extensions robustness', () => {
  it('survives malformed config files, leaving only plugin-scope servers and no user-scope hooks', () => {
    buildFixture();
    for (const f of configFiles) writeFileSync(f, f.endsWith('.toml') ? '= = =' : '{ bad');

    let res: ReturnType<typeof collectExtensions> | undefined;
    expect(() => (res = collectExtensions(projects()))).not.toThrow();
    for (const a of res!.agents) {
      expect(a.mcpServers?.filter((s) => s.scope !== 'plugin') ?? [], `${a.connectorId} mcp`).toEqual([]);
      expect(a.hooks?.filter((h) => h.scope === 'user') ?? [], `${a.connectorId} hooks`).toEqual([]);
    }
  });

  it('isolates a throwing connector to that kind of that agent', () => {
    buildFixture();
    const baseline = collectExtensions(projects());

    const target = connectors.find((c) => c.id === 'claude-code')!;
    vi.spyOn(target, 'mcpServers').mockImplementation(() => {
      throw new Error('boom');
    });
    vi.spyOn(target, 'projectMcpServers').mockImplementation(() => {
      throw new Error('boom');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = collectExtensions(projects());
    expect(agent(res, 'claude-code').mcpServers).toEqual([]);
    expect(agent(res, 'claude-code').hooks).toEqual(agent(baseline, 'claude-code').hooks);
    expect(agent(res, 'claude-code').plugins).toEqual(agent(baseline, 'claude-code').plugins);
    for (const other of res.agents.filter((a) => a.connectorId !== 'claude-code')) {
      expect(other).toEqual(agent(baseline, other.connectorId));
    }
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('boom');
  });

  it('skips Codex hooks.state trust records and keeps the one real hook', () => {
    const ctx = makeCtx(work);
    pointEnvAt(work);
    ctx.file(
      join(work, 'codex', 'config.toml'),
      `[hooks.state."x:hooks.json:stop:0:0"]
trusted_hash = "sha256:abc"

[[hooks.Stop]]
matcher = "x"

[[hooks.Stop.hooks]]
type = "command"
command = "./stop.sh"
`,
    );
    const hooks = agent(collectExtensions(), 'codex').hooks!;
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ event: 'Stop', command: './stop.sh', scope: 'user' });
  });
});
