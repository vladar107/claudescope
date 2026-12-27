import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { InsightsResponse } from '@claudescope/shared';
import { INSIGHT_DETECTORS } from '@claudescope/shared';
import { at, jsonl } from './helpers.js';
import { antigravityMcpSession } from './connector-fixtures/antigravity.js';
import { rollout } from './connector-fixtures/codex.js';
import { bashSession } from './connector-fixtures/freehand.js';
import { grokMcpUpdates, grokUseToolSession } from './connector-fixtures/grok.js';

const projectsDir = process.env.CLAUDE_PROJECTS_DIR!;
const CWD = '/tmp/insightsproj';
const RANGE = 'from=2026-01-01&to=2026-01-31&timeZone=UTC';
const GROUPING_RANGE = 'from=2026-03-01&to=2026-03-31&timeZone=UTC';

interface Failure {
  text: string;
  forkedFrom?: string;
  tool?: string;
  alongside?: string;
  meanwhile?: string;
  thenInterrupt?: boolean;
}

type Call = [name: string, input: Record<string, unknown>];

function writeSession(id: string, day: string, failures: Failure[], calls: Call[] = []): void {
  const dir = join(projectsDir, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const ts = (s: number): string => `${day}T10:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000Z`;
  const rows: unknown[] = [
    { type: 'user', uuid: `${id}-u0`, parentUuid: null, sessionId: id, timestamp: ts(0), cwd: CWD, isSidechain: false, message: { role: 'user', content: 'go' } },
  ];
  failures.forEach((f, i) => {
    const fork = f.forkedFrom ? { forkedFrom: { sessionId: f.forkedFrom, messageUuid: 'x' } } : {};
    const base = { sessionId: id, cwd: CWD, isSidechain: false, ...fork };
    rows.push(
      {
        ...base,
        type: 'assistant',
        uuid: `${id}-a${i}`,
        parentUuid: `${id}-u0`,
        timestamp: ts(4 * i + 1),
        message: {
          id: `msg-${id}-${i}`,
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'tool_use', id: `${id}-t${i}`, name: f.tool ?? 'Bash', input: { command: 'run' } },
            ...(f.alongside ? [{ type: 'tool_use', id: `${id}-p${i}`, name: f.alongside, input: {} }] : []),
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    );
    if (f.meanwhile) {
      rows.push({
        ...base,
        isSidechain: true,
        type: 'assistant',
        uuid: `${id}-s${i}`,
        parentUuid: null,
        timestamp: ts(4 * i + 2),
        message: {
          id: `msg-${id}-s${i}`,
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: `${id}-st${i}`, name: f.meanwhile, input: {} }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      });
    }
    rows.push(
      {
        ...base,
        type: 'user',
        uuid: `${id}-r${i}`,
        parentUuid: `${id}-a${i}`,
        timestamp: ts(4 * i + 3),
        message: {
          role: 'user',
          content: [
            ...(f.alongside ? [{ type: 'tool_result', tool_use_id: `${id}-p${i}`, content: 'ok' }] : []),
            { type: 'tool_result', tool_use_id: `${id}-t${i}`, is_error: true, content: f.text },
          ],
        },
      },
    );
    if (f.thenInterrupt) {
      rows.push({
        ...base,
        type: 'user',
        uuid: `${id}-x${i}`,
        parentUuid: `${id}-r${i}`,
        timestamp: ts(4 * i + 4),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      });
    }
  });
  if (calls.length > 0) {
    rows.push({
      type: 'assistant',
      uuid: `${id}-calls`,
      parentUuid: `${id}-u0`,
      sessionId: id,
      timestamp: ts(600),
      cwd: CWD,
      isSidechain: false,
      message: {
        id: `msg-${id}-calls`,
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: calls.map(([name, input], i) => ({ type: 'tool_use', id: `${id}-c${i}`, name, input })),
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
  }
  writeFileSync(join(dir, `${id}.jsonl`), jsonl(rows));
}

const LONG_AGO = new Date('2025-06-01T00:00:00.000Z');
const IN_THE_WINDOW = new Date('2026-01-10T00:00:00.000Z');

function writeDefinition(path: string, name: string, description: string, installed = LONG_AGO): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: ${description}\n---\n`);
  utimesSync(path, installed, installed);
}

function writeExtensions(): void {
  const home = dirname(projectsDir);
  const skill = (dir: string, name: string, description: string, installed?: Date): void =>
    writeDefinition(join(dir, 'skills', name, 'SKILL.md'), name, description, installed);
  skill(home, 'busy', 'loaded in a session');
  skill(home, 'dusty', 'twenty characters ok');
  skill(home, 'fresh', 'installed too late to judge', IN_THE_WINDOW);
  writeDefinition(join(home, 'agents', 'surveyor.md'), 'surveyor', 'spawned in a session');
  writeDefinition(join(home, 'agents', 'idler.md'), 'idler', 'never spawned');

  const plugin = join(home, 'plugins', 'pl');
  skill(plugin, 'review', 'another twenty chars');
  writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { bundled: { command: 'b' }, 'idle-bundled': { command: 'b' } } }));
  writeFileSync(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'pl@market': [{ scope: 'user', installPath: plugin }] } }));

  const codexHome = dirname(process.env.CODEX_SESSIONS_DIR!);
  skill(codexHome, 'mine', 'the user wrote it');
  skill(join(home, '..', '.agents'), 'common', 'every agent reads it');
  writeDefinition(join(codexHome, 'skills', '.system', 'builtin', 'SKILL.md'), 'builtin', 'ships with Codex');

  const registered = join(home, '..', 'registered');
  skill(registered, 'traceable', 'a load of it is recorded');
  writeDefinition(join(registered, 'tools', 'untraceable', 'SKILL.md'), 'untraceable', 'a load of it is not');
  const antigravityConfig = join(dirname(process.env.ANTIGRAVITY_CLI_DIR!), 'config');
  mkdirSync(antigravityConfig, { recursive: true });
  writeFileSync(
    join(antigravityConfig, 'skills.json'),
    JSON.stringify({ entries: [{ path: join(registered, 'skills') }, { path: join(registered, 'tools') }] }),
  );
}

const MODULE = (n: number): Failure => ({ text: `npm ERR!\nError: Cannot find module '/repo/pkg${n}/index.js'` });
const LOCKED = (forkedFrom?: string): Failure => ({ text: 'fatal: Unable to create index.lock: File exists', forkedFrom });
const INTERRUPTED: Failure = { text: '[Request interrupted by user for tool use]' };
const REFUSED: Failure = {
  text: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing.",
  tool: 'Edit',
  meanwhile: 'Grep',
  thenInterrupt: true,
};
const INTERRUPTED_TOO: Failure = { ...INTERRUPTED, thenInterrupt: true };
const RULED_OUT: Failure = { text: 'Permission to use Bash with command git push has been denied.' };
const refusedAt = (tool: string): Failure => ({ text: REFUSED.text, tool });
const interruptedAt = (tool: string): Failure => ({ ...INTERRUPTED_TOO, tool });

function writePluginServer(root: string, mcpFile: string, manifest: Record<string, unknown>, server = 'kit-docs'): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'plugin.json'), JSON.stringify(manifest));
  writeFileSync(join(root, mcpFile), JSON.stringify({ mcpServers: { [server]: { command: 'kit' } } }));
}

async function writeGrok(): Promise<void> {
  const home = dirname(process.env.GROK_SESSIONS_DIR!);
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'config.toml'),
    ['probe-docs', 'by-file', 'idle'].map((name) => `[mcp_servers.${name}]\ncommand = "x"\n`).join('') +
      '[plugins]\nenabled = ["probe-kit"]\n',
  );
  writePluginServer(join(home, 'plugins', 'probe-kit'), '.mcp.json', { name: 'probe-kit' });
  writePluginServer(join(home, 'plugins', 'off-kit'), '.mcp.json', { name: 'off-kit' }, 'off-docs');
  await grokUseToolSession('grok-mcp-use', [
    { tool_name: 'probe-docs__echo_text', tool_input: { text: 'one' } },
    { file: '/abs/call.json' },
    { tool_name: 'kit-docs__echo_text', tool_input_file: '/abs/args.json' },
  ], grokMcpUpdates('call-g1', 'by-file', 'echo_text'));
  for (let n = 0; n < 9; n++) await grokUseToolSession(`grok-quiet-${n}`, []);
}

async function writeAntigravity(): Promise<void> {
  const config = join(dirname(process.env.ANTIGRAVITY_CLI_DIR!), 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { 'probe-docs': { command: 'x' }, 'kit-docs': { command: 'x' } } }),
  );
  // agy names the server after the plugin's directory, not after its manifest.
  writePluginServer(join(config, 'plugins', 'probe-kit'), 'mcp_config.json', { name: 'Probe Kit Display' });
  const conv = (n: number): string => `99999999-0000-4000-8000-00000000010${n}`;
  await antigravityMcpSession(conv(0), [
    { server: 'probe-docs', tool: 'echo_text', error: 'echo: one' },
    { server: 'probe-kit_kit-docs', tool: 'echo_text' },
  ]);
  for (let n = 1; n < 10; n++) await antigravityMcpSession(conv(n), []);
}

let app: FastifyInstance | undefined;

beforeAll(async () => {
  writeSession('ins-1', '2026-01-06', [MODULE(1), LOCKED(), INTERRUPTED_TOO, REFUSED, RULED_OUT, RULED_OUT, refusedAt('Bash'), refusedAt('Read'), interruptedAt('Read')]);
  writeSession('ins-2', '2026-01-14', [MODULE(2), LOCKED(), INTERRUPTED_TOO, REFUSED, RULED_OUT, refusedAt('Read'), interruptedAt('Read')]);
  writeSession('ins-3', '2026-01-21', [
    MODULE(3), INTERRUPTED_TOO, REFUSED, RULED_OUT,
    ...Array.from({ length: 3 }, () => refusedAt('Write')),
    ...Array.from({ length: 3 }, () => interruptedAt('Write')),
  ]);
  writeSession('ins-fork', '2026-01-22', [LOCKED('ins-2')]);
  writeSession('ins-old', '2025-11-03', [MODULE(4)]);
  const calls: Call[] = [
    ['Skill', { skill: 'busy' }],
    ['Agent', { description: 'Look', subagent_type: 'surveyor', prompt: 'Look around.' }],
    ['mcp__plugin_pl_bundled__search', { q: 'x' }],
  ];
  for (let n = 0; n < 7; n++) writeSession(`ins-quiet-${n}`, '2026-01-27', [], n === 0 ? calls : []);
  const missing = 'File does not exist.';
  for (const n of [1, 2, 3]) {
    writeSession(`ins-group-${n}`, `2026-03-0${n + 1}`, [
      { text: missing, tool: 'Read' },
      { text: missing, tool: 'Bash', alongside: n === 1 ? 'Bash' : undefined },
      { text: `connect ECONNREFUSED 127.0.0.1:${n}`, tool: 'Bash', alongside: 'Read' },
      { text: 'Exit code 1\n./src/History.sln' },
      { text: 'Exit code 1\n000' },
      { text: 'Exit code 1' },
      { text: 'Exit code 1\nFAIL' },
    ]);
  }
  writeExtensions();
  writeFileSync(
    join(projectsDir, '..', '..', '.claude.json'),
    JSON.stringify({
      mcpServers: { 'idle-global': { command: 'idle' }, 'switched-off': { command: 'off', disabled: true } },
      projects: {
        [CWD]: { mcpServers: { 'idle-here': { command: 'idle' } } },
        '/tmp/no-sessions-here': { mcpServers: { 'idle-elsewhere': { command: 'idle' } } },
      },
    }),
  );

  const freehandSessions = process.env.FREEHAND_SESSIONS_DIR!;
  mkdirSync(freehandSessions, { recursive: true });
  writeFileSync(
    join(freehandSessions, '..', 'config.json'),
    JSON.stringify({ mcp_servers: { 'team.docs': { command: 'docs' }, idle: { command: 'idle' } } }),
  );
  await bashSession('20260801-090000-mcpuse', 'search', `freehand mcp call team.docs search '{"q":"x"}'`, 'found\n');
  for (let n = 0; n < 9; n++) await bashSession(`20260801-090000-quiet${n}`, 'list', 'ls', 'a\n');
  for (let n = 0; n < 10; n++) {
    await rollout(`019f9999-aaaa-7bbb-8ccc-00000000010${n}`, [
      { type: 'session_meta', timestamp: at(0), payload: { id: `codex-quiet-${n}`, cwd: '/tmp/quiet' } },
      { type: 'response_item', timestamp: at(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
    ]);
  }

  await writeGrok();
  await writeAntigravity();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  const { closeConnection } = await import('../src/db/duckdb.js');
  await closeConnection();
});

async function insights(query: string): Promise<InsightsResponse> {
  const res = await app!.inject({ method: 'GET', url: `/api/analytics/insights?${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as InsightsResponse;
}

describe('/api/analytics/insights', () => {
  it('folds one failure across sessions and ignores fork copies, interrupts and refusals', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const errors = res.findings.filter((f) => f.detector === 'repeated-tool-error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.title).toContain('Cannot find module');
    expect(errors[0]!.sessions).toBe(3);
    expect(errors[0]!.occurrences).toBe(3);
    expect(errors[0]!.evidence.map((e) => e.sessionId)).toEqual(['ins-3', 'ins-2', 'ins-1']);
    expect(errors[0]!.targets.map((t) => t.kind)).toEqual(['instructions', 'instructions', 'hooks', 'hooks']);
  });

  it('keeps failures of different tools apart and forms none from output that names no error', async () => {
    const res = await insights(`agent=claude-code&${GROUPING_RANGE}`);
    const errors = res.findings.filter((f) => f.detector === 'repeated-tool-error');
    const group = (tool: string, line: string) =>
      errors.filter((f) => f.title.startsWith(`${tool} `) && f.title.includes(line)).map((f) => [f.occurrences, f.sessions]);
    expect(errors).toHaveLength(3);
    expect(group('Read', 'File does not exist.')).toEqual([[3, 3]]);
    expect(group('Bash', 'File does not exist.')).toEqual([[3, 3]]);
    expect(group('Bash or Read', 'ECONNREFUSED')).toEqual([[3, 3]]);
  });

  it('gives evidence that opens the turn that made the failed call', async () => {
    const res = await insights(`agent=claude-code&${GROUPING_RANGE}`);
    const finding = res.findings.find((f) => f.detector === 'repeated-tool-error' && f.title.includes('ECONNREFUSED'))!;
    expect(finding.evidence).toHaveLength(3);
    for (const { sessionId, uuid } of finding.evidence) {
      const detail = await app!.inject({ method: 'GET', url: `/api/sessions/${sessionId}?around=${uuid}&radius=0` });
      const { window, thread } = detail.json() as { window: { anchorFound: boolean }; thread: { uuid: string }[] };
      expect([window.anchorFound, thread.map((t) => t.uuid)]).toEqual([true, [`${sessionId}-a2`]]);
    }
  });

  it('counts refusals once, under the refused call\'s own tool', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const denied = res.findings.filter((f) => f.detector === 'denied-calls');
    expect(denied.map((f) => [f.title, f.occurrences, f.sessions])).toEqual([
      ['Refused by permission rule: 4 Bash calls', 4, 3],
      ['You refused 3 Edit calls', 3, 3],
    ]);
    expect(denied[0]!.suggestion).toContain('A deny rule keeps blocking Bash');
    const interrupts = res.findings.filter((f) => f.detector === 'interrupts');
    expect(interrupts.map((f) => [f.title, f.occurrences])).toEqual([['Interrupted 3 times during Bash calls', 3]]);
  });

  it('reports a project MCP server unused only where its project had sessions', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const mcp = res.findings.find((f) => f.detector === 'unused-mcp');
    expect(mcp?.subjects).toEqual(['idle-bundled (plugin pl)', 'idle-global', `idle-here (${CWD})`]);
    expect(mcp?.severity).toBe('medium');
  });

  it('reports the skills and subagents that were there all along and never used', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const unused = (kind: string) => res.findings.find((f) => f.detector === `unused-${kind}`);
    expect(unused('skill')).toMatchObject({
      severity: 'low',
      title: '2 skills of 3 never loaded in the window',
      subjects: ['dusty', 'pl:review (plugin pl)'],
      estimatedSavings: { tokens: ((20 + 20) / 4) * res.sessions },
    });
    expect(unused('subagent')).toMatchObject({ title: '1 subagent of 2 never spawned in the window', subjects: ['idler'] });
  });

  it('never tells the user to remove a skill the harness ships', async () => {
    const res = await insights('agent=codex&from=2026-07-27&to=2026-08-02&timeZone=UTC');
    expect(res.findings.find((f) => f.detector === 'unused-skill')?.subjects).toEqual(['common (shared with other agents)', 'mine']);
  });

  it('never reports a registered skill whose loads leave no trace', async () => {
    const res = await insights('agent=antigravity&from=2026-07-27&to=2026-08-02&timeZone=UTC');
    expect(res.findings.find((f) => f.detector === 'unused-skill')).toMatchObject({
      title: '2 skills of 2 never loaded in the window',
      subjects: ['common (shared with other agents)', 'traceable'],
    });
  });

  it('lists the most severe finding first', async () => {
    const found = (await insights(`agent=claude-code&${RANGE}`)).findings.map((f) => f.severity);
    const rank = ['high', 'medium', 'low'];
    expect(new Set(found).size).toBeGreaterThan(1);
    expect(found).toEqual([...found].sort((a, b) => rank.indexOf(a) - rank.indexOf(b)));
  });

  it('credits an MCP call a wrapper made without counting it as a tool call', async () => {
    const res = await insights('agent=freehand&from=2026-07-27&to=2026-08-02&timeZone=UTC');
    expect(res.detectors.find((d) => d.detector === 'unused-mcp')?.available).toBe(true);
    expect(res.findings.find((f) => f.detector === 'unused-mcp')).toMatchObject({ severity: 'low', subjects: ['idle'] });
    const tools = await app!.inject({ method: 'GET', url: '/api/analytics/tools?from=2026-07-27&to=2026-08-02&timeZone=UTC' });
    const { rows } = tools.json() as { rows: { tool: string; agent: string }[] };
    expect(rows.filter((r) => r.agent === 'freehand').map((r) => r.tool)).toEqual(['Bash']);
  });

  it.each([
    // Grok also loads the user servers of ~/.claude.json, and not `off-docs`, whose plugin nobody enabled.
    ['grok', ['idle', 'idle-global']],
    // The plugin's server of the same name was the one called.
    ['antigravity', ['kit-docs']],
  ])('reports only the MCP servers %s never called', async (agent, idle) => {
    const res = await insights(`agent=${agent}&from=2026-07-27&to=2026-08-02&timeZone=UTC`);
    expect(res.sessions).toBe(10);
    expect(res.detectors.find((d) => d.detector === 'unused-mcp')?.available).toBe(true);
    expect(res.findings.find((f) => f.detector === 'unused-mcp')?.subjects).toEqual(idle);
  });

  it('counts only sessions in the window and reports every week of it', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    expect(res.sessions).toBe(11);
    const weekly = res.findings.find((f) => f.detector === 'repeated-tool-error')!.weekly;
    expect(weekly.map((w) => w.week)).toEqual(['2025-12-29', '2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']);
    expect(weekly.map((w) => w.count)).toEqual([0, 1, 1, 1, 0]);
  });

  it('answers a window that ends before it starts with no sessions, not an error', async () => {
    const res = await insights('agent=claude-code&from=2026-01-31&to=2026-01-01&timeZone=UTC');
    expect([res.sessions, res.findings.length]).toEqual([0, 0]);
  });

  it('lists every detector, with a reason for each one the harness cannot feed', async () => {
    for (const agent of ['claude-code', 'junie']) {
      const res = await insights(`agent=${agent}&${RANGE}`);
      expect(res.detectors.map((d) => d.detector)).toEqual([...INSIGHT_DETECTORS]);
      for (const d of res.detectors.filter((x) => !x.available)) expect(d.reason, `${agent} ${d.detector}`).toBeTruthy();
    }
    const junie = await insights(`agent=junie&${RANGE}`);
    expect(junie.detectors.find((d) => d.detector === 'repeated-tool-error')?.available).toBe(false);
  });

  it('requires a known agent', async () => {
    for (const query of ['', 'agent=nope', `agent=${encodeURIComponent("' OR 1=1 --")}`]) {
      const res = await app!.inject({ method: 'GET', url: `/api/analytics/insights?${query}&${RANGE}` });
      expect(res.statusCode, query).toBe(400);
    }
  });
});
