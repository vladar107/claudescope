import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LIVE_WINDOW_MINUTES } from '@claudescope/shared';
import {
  APP_VERSION,
  CLAUDESCOPE_HOME,
  PORT as DEFAULT_PORT,
  autoRestartEnabled,
  ensureStateDir,
} from './config.js';
import { claudeProjectsDir, openBrowserOnStart } from './settings.js';
import { contractHome } from './util/paths.js';
import {
  DAEMON_FILE,
  LOG_FILE,
  classifyExisting,
  daemonOwnsPid,
  fetchDaemonHealth,
  isAlive,
  isHealthy,
  planWedgeAction,
  readDaemon,
  spawnDaemon,
  terminateDaemon,
  waitForHealth,
  type DaemonRecord,
} from './daemon.js';
import { sessionStartHookMain } from './agent/hook.js';
import { ApiClient } from './agent/api-client.js';
import {
  detectedTimeZone,
  queryAnalytics,
  queryCorrections,
  queryDigest,
  queryInsights,
  queryLive,
  queryProjects,
  queryResolve,
  querySearch,
  querySession,
  querySessions,
} from './agent/query.js';
import { ensureDaemon } from './daemon.js';
import { PKG, getLatestVersion, isNewer } from './update-check.js';
import { detectInstallMethod } from './install-method.js';
import { openBrowser } from './util/open-browser.js';

async function start(port: number, open: boolean): Promise<void> {
  ensureStateDir();

  const existing = readDaemon();
  const state = await classifyExisting(existing, isAlive, isHealthy);
  if (state === 'healthy' && existing) {
    const runningVersion = (await fetchDaemonHealth(existing.port))?.version;
    const skewed = runningVersion !== undefined && runningVersion !== APP_VERSION;
    if (!skewed || !autoRestartEnabled()) {
      if (skewed) {
        console.log(
          `⚠ running daemon is v${runningVersion}, this CLI is v${APP_VERSION} ` +
            '(auto-restart disabled — run `claudescope restart` to align them)',
        );
      }
      announceRunning(existing, open);
      return;
    }
    console.log(`› Running daemon is v${runningVersion}, this CLI is v${APP_VERSION} — restarting it…`);
    try {
      const action = await terminateDaemon(existing);
      if (action.kind === 'refuse') {
        console.log(`⚠ ${action.message}`);
        announceRunning(existing, open);
        return;
      }
      if (action.kind === 'discard') console.log(`› ${action.message}`);
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
  }
  if (state === 'stale') rmSync(DAEMON_FILE, { force: true });
  if (state === 'wedged' && existing) {
    const action = planWedgeAction(existing, daemonOwnsPid(existing.pid));
    if (action.kind === 'refuse') {
      console.error(`✗ ${action.message}`);
      process.exitCode = 1;
      return;
    }
    if (action.kind === 'discard') {
      console.log(`› ${action.message}`);
      rmSync(DAEMON_FILE, { force: true });
    } else {
      console.log(`claudescope (pid ${existing.pid}) is unresponsive; restarting it…`);
      try {
        await terminateDaemon(existing, () => true);
      } catch (err) {
        console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
    }
  }

  const url = `http://localhost:${port}`;
  spawnDaemon(port);

  process.stdout.write('› Starting claudescope');
  const ok = await waitForHealth(port, 20000, () => process.stdout.write('.'));
  if (!ok) {
    console.error(`\n✗ Server did not become healthy on port ${port}.`);
    const tail = logTail(15);
    if (tail) console.error(`\nLast lines of ${LOG_FILE}:\n${tail}`);
    console.error('\nFull log: claudescope logs');
    process.exitCode = 1;
    return;
  }
  console.log(`\n✓ claudescope running → ${url}`);
  console.log(`  ${await sourcesLine()}`);
  if (open) openBrowser(url);
  await maybeNotifyUpdate(false);
}

async function stop(): Promise<boolean> {
  const d = readDaemon();
  if (!d || !isAlive(d.pid)) {
    console.log('claudescope is not running.');
    rmSync(DAEMON_FILE, { force: true });
    return true;
  }
  try {
    const action = await terminateDaemon(d);
    if (action.kind === 'refuse') {
      console.error(`✗ ${action.message}`);
      process.exitCode = 1;
      return false;
    }
    if (action.kind === 'discard') console.log(`› ${action.message}`);
    else console.log(`✓ Stopped claudescope (pid ${d.pid}).`);
    return true;
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return false;
  }
}

function announceRunning(existing: DaemonRecord, open: boolean): void {
  const runningUrl = loopbackUrl(existing.port);
  console.log(`✓ claudescope is already running${runningUrl ? ` → ${runningUrl}` : ''}`);
  if (!runningUrl) {
    console.log('⚠ daemon.json records an invalid port — run `claudescope restart`.');
  } else if (open) {
    openBrowser(runningUrl);
  }
}

async function status(): Promise<void> {
  const d = readDaemon();
  if (d && isAlive(d.pid) && (await isHealthy(d.port))) {
    console.log(`● running   ${d.url}   (pid ${d.pid}, v${d.version})`);
  } else {
    console.log(`○ stopped   (installed v${APP_VERSION})`);
  }
  await maybeNotifyUpdate(true);
}

async function openApp(session: string | undefined, around: string | undefined): Promise<void> {
  if (around !== undefined && session === undefined) {
    throw new UsageError('usage: claudescope open [--session id] [--around uuid]');
  }
  if (session !== undefined && session.length === 0) {
    throw new UsageError('--session expects a non-empty session id');
  }
  if (around !== undefined && around.length === 0) {
    throw new UsageError('--around expects a non-empty message uuid');
  }

  const d = await ensureDaemon();
  const baseUrl = loopbackUrl(d.port);
  if (!baseUrl) {
    throw new UsageError('claudescope daemon returned an invalid port; run `claudescope restart`');
  }
  const url = session
    ? `${baseUrl}/sessions/${encodeURIComponent(session)}${around ? `#${encodeURIComponent(around)}` : ''}`
    : baseUrl;
  openBrowser(url);
}

function loopbackUrl(port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}`;
}

async function sourcesLine(): Promise<string> {
  const { detectedConnectors } = await import('./connectors/registry.js');
  const dirs = detectedConnectors().map((c) => contractHome(c.sourceDir));
  const shown = dirs.length > 0 ? dirs : [contractHome(claudeProjectsDir())];
  return `Sources: ${shown.join(', ')} (read-only)`;
}

function logTail(n: number): string {
  try {
    return readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}

function logs(follow: boolean): void {
  if (!existsSync(LOG_FILE)) {
    console.log('No logs yet.');
    return;
  }
  if (follow && process.platform !== 'win32') {
    spawnSync('tail', ['-f', LOG_FILE], { stdio: 'inherit' });
  } else {
    process.stdout.write(readFileSync(LOG_FILE, 'utf8'));
  }
}

async function confirm(question: string, defaultYes: boolean): Promise<boolean> {
  if (!process.stdin.isTTY) return defaultYes;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `))
      .trim()
      .toLowerCase();
    if (!answer) return defaultYes;
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

export async function update(skipConfirm: boolean): Promise<void> {
  const latest = await getLatestVersion(true).catch(() => null);
  if (latest && !isNewer(latest, APP_VERSION)) {
    console.log(`✓ Already on the latest version (v${APP_VERSION}).`);
    return;
  }

  const method = detectInstallMethod();
  if (method === 'brew') {
    console.log('claudescope was installed via Homebrew.');
    console.log('  Run: brew upgrade vladar107/tap/claudescope');
    return;
  }
  if (method === 'nix') {
    console.log('claudescope was installed via Nix.');
    console.log('  Run: nix profile upgrade claudescope');
    console.log('  (flake users: re-run `nix run --refresh github:vladar107/claudescope`)');
    return;
  }
  if (!latest) {
    console.log('⚠ Could not reach the npm registry to confirm the latest version.');
  }
  const target = latest ? `v${APP_VERSION} → v${latest}` : `v${APP_VERSION} → latest`;
  console.log(`› Will run: npm install -g ${PKG}@latest  (${target})`);
  if (!skipConfirm && !(await confirm('Proceed?', true))) {
    console.log('Aborted.');
    return;
  }
  console.log(`› Updating ${PKG}…`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npm, ['install', '-g', `${PKG}@latest`, '--no-fund', '--no-audit'], {
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    const output = [res.stdout, res.stderr, res.error?.message].filter(Boolean).join('\n').trim();
    if (output) console.error(output);
    console.error(
      `✗ Update failed. If you run via npx, just re-run \`npx ${PKG}\` to get the latest.`,
    );
    process.exitCode = 1;
    return;
  }
  if (!(await stop())) return;
  console.log('✓ Updated. Restarting…');
  spawnSync('claudescope', ['start'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

async function maybeNotifyUpdate(force: boolean): Promise<void> {
  try {
    const latest = await getLatestVersion(force);
    if (latest && isNewer(latest, APP_VERSION)) {
      console.log(`\n  ⬆ Update available: v${APP_VERSION} → v${latest}.  Run: claudescope update`);
    }
  } catch {}
}

async function pricingUpdate(): Promise<void> {
  try {
    const { refreshPricing } = await import('./data/pricing/refresh.js');
    const { modelCount, changed, path } = await refreshPricing();
    console.log(`✓ Pricing updated: ${modelCount} models (${changed} changed) → ${path}`);
    console.log('  A running server picks up the new rates automatically (newly indexed events).');
  } catch (err) {
    console.error(`✗ Pricing update failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error('  Existing rates are unchanged.');
    process.exitCode = 1;
  }
}

export class UsageError extends Error {}

export function parsePort(raw: string | undefined, dflt: number): number {
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new UsageError(`--port expects an integer between 1 and 65535 (got '${raw}')`);
  }
  return n;
}

function intFlag(name: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} expects a non-negative integer, got '${v}'`);
  return n;
}

function enumFlag<T extends string>(name: string, v: string | undefined, allowed: readonly T[]): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    throw new UsageError(`--${name} must be one of: ${allowed.join(', ')} (got '${v}')`);
  }
  return v as T;
}

function machineFlag(value: string | undefined): string | undefined {
  if (value !== undefined && value.trim().length === 0) {
    throw new UsageError('--machine expects a non-empty machine id or name');
  }
  return value;
}

async function runQuery(prepare: () => (client: ApiClient) => Promise<string>): Promise<void> {
  try {
    const fn = prepare();
    const d = await ensureDaemon();
    const client = new ApiClient(`http://127.0.0.1:${d.port}`);
    console.log(await fn(client));
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

const EXIT_NOT_RUNNING = 3;
const EXIT_NOT_RESPONDING = 4;

async function runLive(prepare: () => (client: ApiClient) => Promise<string>): Promise<void> {
  try {
    const fn = prepare();
    const d = readDaemon();
    const state = await classifyExisting(d, isAlive, isHealthy);
    if (state === 'wedged') {
      console.error('✗ claudescope is not responding (it may be busy; if it stays that way: claudescope restart)');
      process.exitCode = EXIT_NOT_RESPONDING;
      return;
    }
    if (!d || state !== 'healthy') {
      console.error('✗ claudescope is not running (start it with: claudescope start)');
      process.exitCode = EXIT_NOT_RUNNING;
      return;
    }
    console.log(await fn(new ApiClient(`http://127.0.0.1:${d.port}`)));
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

function pricingHelp(): void {
  console.log(`Usage: claudescope pricing <subcommand>

Subcommands:
  update    Fetch current model prices (LiteLLM) into the local rate table`);
}

function help(): void {
  console.log(`claudescope v${APP_VERSION} — local viewer for AI coding-agent transcripts

Usage: claudescope [command] [options]

Commands:
  start            Start the server in the background (default), open the browser
  stop             Stop the background server
  restart          Restart the background server
  status           Show whether the server is running and if an update exists
  open             Open the app, starting it first if needed
                   [--session id] [--around uuid]
  logs [-f]        Print the server log (-f / --follow to tail it)
  mcp              Run an MCP stdio server exposing transcript search/reading
                   (register with: claude mcp add claudescope -- claudescope mcp)
  update [-y]      Upgrade to the latest published version and restart
  pricing update   Fetch current model prices (LiteLLM) into the local rate table
  hook session-start
                   Plugin SessionStart hook: after a compaction, prints the
                   recovery pointer for the session (harness JSON on stdin)
  help             Show this help
  version          Print the installed version

Query commands (read-only; start the background server on first use):
  search "<query>" Full-text search across transcripts and agent memory
                   [--project id] [--machine id|name] [--role user|assistant]
                   [--scope sessions|memory|all] [--limit N]
                   [--literal] (exact substring, for errors/identifiers)
  sessions         List sessions [--project id] [--cwd path] [--agent id] [--branch name] [--surface name]
                   [--machine id|name] [--sort recent|oldest|tokens|cost|messages] [--q substr]
                   [--limit N] [--offset N]
  session <id>     One session as Markdown — a window of turns, pageable
                   [--offset N] [--limit N] [--around uuid] [--radius N] [--tail N]
                   [--max-tool-chars N] [--redact]
  projects         List projects
  analytics        Token/cost aggregates [--group-by project|model|day|agent|tool|skill]
                   [--project id] [--machine id|name] [--from date] [--to date] [--timezone IANA]
                   (tool|skill count calls, not tokens/cost)
  digest           Week-in-review Markdown [--machine id|name] [--from date] [--to date]
                   [--timezone IANA] (default: last 7 calendar days in the machine time zone)
  insights         Ranked findings for one harness: repeated errors, unused skills, context pressure, …
                   --agent claude-code|codex|pi|… [--project id] [--machine id|name] [--from date] [--to date]
                   [--timezone IANA] (default: last 30 calendar days)
  corrections      User turns that correct one harness, grouped by the tool that came before
                   (same options as insights)
  resolve          Which session a terminal belongs to [--session id] [--cwd path]
                   (exact id, else the live/newest session of the project at or
                   nearest above --cwd; exits 0 for every match, including none)
  live             Sessions written to recently, with what each is doing
                   [--window 5|15|60] [--full] (with --json: last text keeps newlines, 4000-char caps)
                   Never starts the server: exits 3 when it is not running,
                   4 when it is running but not responding.
  All query commands accept --json for the raw API response (ignores --redact).

Options:
  --port <n>       Port to listen on (default ${DEFAULT_PORT}, or $PORT)
  --no-open        Don't open the browser on start
  -y, --yes        Skip the confirmation prompt (for \`update\`)

State (index, pricing, logs, PID) lives in ${CLAUDESCOPE_HOME}
(override with $CLAUDESCOPE_HOME). Source directories are per agent and
configurable in the web UI's Settings page, or via env vars
(see https://github.com/vladar107/claudescope/blob/main/docs/configuration.md).
Settings edited in the web UI persist to settings.json in the state dir
(env vars always win over saved settings).
CLAUDESCOPE_AUTO_RESTART=0 disables automatic daemon restarts on version skew.`);
}

function parseCliArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        follow: { type: 'boolean', short: 'f' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        yes: { type: 'boolean', short: 'y' },
        'no-open': { type: 'boolean' },
        project: { type: 'string' },
        cwd: { type: 'string' },
        agent: { type: 'string' },
        branch: { type: 'string' },
        surface: { type: 'string' },
        machine: { type: 'string' },
        role: { type: 'string' },
        scope: { type: 'string' },
        literal: { type: 'boolean' },
        sort: { type: 'string' },
        q: { type: 'string' },
        limit: { type: 'string' },
        offset: { type: 'string' },
        session: { type: 'string' },
        around: { type: 'string' },
        radius: { type: 'string' },
        tail: { type: 'string' },
        'max-tool-chars': { type: 'string' },
        redact: { type: 'boolean' },
        json: { type: 'boolean' },
        'group-by': { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        timezone: { type: 'string' },
        window: { type: 'string' },
        full: { type: 'boolean' },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export async function main(): Promise<void> {
  const { values, positionals } = parseCliArgs();

  const port = parsePort(values.port, DEFAULT_PORT);
  const open = values['no-open'] ? false : openBrowserOnStart();

  let command = positionals[0];
  if (!command) command = values.help ? 'help' : values.version ? 'version' : 'start';

  switch (command) {
    case 'start':
      await start(port, open);
      break;
    case 'stop':
      await stop();
      break;
    case 'restart':
      if (await stop()) await start(port, open);
      break;
    case 'status':
      await status();
      break;
    case 'open':
      await openApp(values.session, values.around);
      break;
    case 'logs':
      logs(Boolean(values.follow));
      break;
    case 'mcp':
      const { runMcpServer } = await import('./agent/mcp.js');
      await runMcpServer();
      break;
    case 'search':
      await runQuery(() => {
        const query = positionals[1];
        if (!query) throw new UsageError('usage: claudescope search "<query>" [--project id] [--machine id|name] [--role user|assistant] [--scope sessions|memory|all] [--literal] [--limit N] [--json]');
        const args = {
          query,
          project: values.project,
          machine: machineFlag(values.machine),
          role: enumFlag('role', values.role, ['user', 'assistant', 'all'] as const),
          scope: enumFlag('scope', values.scope, ['sessions', 'memory', 'all'] as const),
          literal: values.literal,
          limit: intFlag('limit', values.limit),
          json: values.json,
        };
        return (client) => querySearch(client, args);
      });
      break;
    case 'sessions':
      await runQuery(() => {
        if (values.project !== undefined && values.cwd !== undefined) {
          throw new UsageError('--project and --cwd are mutually exclusive (--cwd resolves to a project id)');
        }
        if (values.cwd !== undefined && values.cwd.length === 0) {
          throw new UsageError('--cwd expects a non-empty path');
        }
        if (values.branch !== undefined && values.branch.length === 0) {
          throw new UsageError('--branch expects a non-empty branch name');
        }
        if (values.surface !== undefined && values.surface.length === 0) {
          throw new UsageError('--surface expects a non-empty surface name');
        }
        const args = {
          project: values.project,
          cwd: values.cwd,
          agent: values.agent,
          branch: values.branch,
          surface: values.surface,
          machine: machineFlag(values.machine),
          sort: enumFlag('sort', values.sort, ['recent', 'oldest', 'tokens', 'cost', 'messages'] as const),
          q: values.q,
          limit: intFlag('limit', values.limit),
          offset: intFlag('offset', values.offset),
          json: values.json,
        };
        return (client) => querySessions(client, args);
      });
      break;
    case 'session':
      await runQuery(() => {
        const id = positionals[1];
        if (!id) throw new UsageError('usage: claudescope session <id> [--offset N] [--limit N] [--around uuid] [--radius N] [--tail N] [--max-tool-chars N] [--redact] [--json]');
        const tail = intFlag('tail', values.tail);
        if (tail !== undefined) {
          if (tail < 1) throw new UsageError(`--tail expects a positive integer, got '${values.tail}'`);
          if (values.offset !== undefined || values.limit !== undefined || values.around !== undefined) {
            throw new UsageError('--tail cannot be combined with --offset, --limit, or --around');
          }
        }
        const args = {
          offset: intFlag('offset', values.offset),
          limit: intFlag('limit', values.limit),
          around: values.around,
          radius: intFlag('radius', values.radius),
          tail,
          maxToolChars: intFlag('max-tool-chars', values['max-tool-chars']),
          redact: values.redact,
          json: values.json,
        };
        return (client) => querySession(client, id, args);
      });
      break;
    case 'projects':
      await runQuery(() => (client) => queryProjects(client, { json: values.json }));
      break;
    case 'digest':
      await runQuery(() => {
        const args = {
          from: values.from,
          to: values.to,
          timeZone: values.timezone ?? detectedTimeZone(),
          machine: machineFlag(values.machine),
          json: values.json,
        };
        return (client) => queryDigest(client, args);
      });
      break;
    case 'insights':
    case 'corrections':
      await runQuery(() => {
        if (!values.agent) {
          throw new UsageError(`usage: claudescope ${command} --agent <id> [--project id] [--machine id|name] [--from date] [--to date] [--timezone IANA] [--json]`);
        }
        const args = {
          agent: values.agent,
          project: values.project,
          machine: machineFlag(values.machine),
          from: values.from,
          to: values.to,
          timeZone: values.timezone ?? detectedTimeZone(),
          json: values.json,
        };
        return (client) => (command === 'insights' ? queryInsights : queryCorrections)(client, args);
      });
      break;
    case 'analytics':
      await runQuery(() => {
        const args = {
          groupBy: enumFlag('group-by', values['group-by'], ['project', 'model', 'day', 'agent', 'tool', 'skill'] as const),
          project: values.project,
          machine: machineFlag(values.machine),
          from: values.from,
          to: values.to,
          timeZone: values.timezone ?? detectedTimeZone(),
          json: values.json,
        };
        return (client) => queryAnalytics(client, args);
      });
      break;
    case 'resolve':
      await runQuery(() => {
        if (values.session === undefined && values.cwd === undefined) {
          throw new UsageError('usage: claudescope resolve [--session id] [--cwd path] [--json] (at least one of --session/--cwd)');
        }
        if (values.session !== undefined && values.session.length === 0) {
          throw new UsageError('--session expects a non-empty session id');
        }
        if (values.cwd !== undefined && values.cwd.length === 0) {
          throw new UsageError('--cwd expects a non-empty path');
        }
        const args = { session: values.session, cwd: values.cwd, json: values.json };
        return (client) => queryResolve(client, args);
      });
      break;
    case 'live':
      await runLive(() => {
        const window = enumFlag('window', values.window, LIVE_WINDOW_MINUTES.map(String));
        const args = {
          windowMin: window === undefined ? undefined : Number(window),
          full: values.full,
          json: values.json,
        };
        return (client) => queryLive(client, args);
      });
      break;
    case 'update':
      await update(Boolean(values.yes));
      break;
    case 'pricing': {
      const sub = positionals[1];
      if (sub === 'update') {
        await pricingUpdate();
      } else {
        pricingHelp();
      }
      break;
    }
    case 'hook': {
      const sub = positionals[1];
      if (sub === 'session-start') {
        await sessionStartHookMain();
      } else {
        console.error('usage: claudescope hook session-start');
        process.exitCode = 1;
      }
      break;
    }
    case 'version':
      console.log(APP_VERSION);
      break;
    case 'help':
      help();
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      help();
      process.exitCode = 1;
  }
}

function isEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    if (err instanceof UsageError) console.error(`✗ ${err.message}`);
    else console.error(err);
    process.exit(1);
  });
}
