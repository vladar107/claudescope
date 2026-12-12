/**
 * CLI query subcommands (`claudescope search|sessions|session|projects|analytics|resolve`)
 * — read-only lookups against the daemon's HTTP API for terminals and scripts.
 *
 * Each command returns the string to print: an aligned table / compact Markdown
 * for humans, or the raw API response as JSON with `--json` (machine-readable;
 * ignores `--redact` and does no shaping). Daemon startup progress goes to
 * stderr (ensureDaemon), so stdout stays clean for piping.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  AnalyticsGroupBy,
  LiveSession,
  MachinesResponse,
  SearchScope,
  SearchType,
  SessionMeta,
  SessionSort,
} from '@claudescope/shared';
import { LIVE_DEFAULT_WINDOW_MINUTES, digestToMarkdown, insightsToMarkdown } from '@claudescope/shared';
import { isMachineId } from '../machine.js';
import { ApiError, type ApiClient } from './api-client.js';
import { matchProject, resolveById, resolveByProject, type ResolveResult } from './resolve.js';
import {
  DEFAULT_LIMIT,
  DEFAULT_MAX_TOOL_CHARS,
  analyticsTotalsLine,
  day,
  fmtCost,
  fmtTokens,
  projectIdForCwd,
  resolveWindowArgs,
  shapeSearchResults,
  shapeSessionMarkdown,
  shapeToolUsage,
  table,
} from './shape.js';

const json = (v: unknown): string => JSON.stringify(v, null, 2);

/** Machine-local IANA time zone for user-facing analytics, with a stable fallback. */
export function detectedTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Cap for free-text columns (titles, cwds) so one long value can't blow up the table. */
const MAX_CELL = 60;

/** How long {@link knownMachines} waits for a just-started daemon to know its machines, and how often it asks. */
const MACHINES_WAIT_MS = 5000;
const MACHINES_POLL_MS = 250;

const clip = (s: string): string => (s.length > MAX_CELL ? `${s.slice(0, MAX_CELL - 1)}…` : s);

export const machineList = (machines: MachinesResponse): string =>
  machines.map((m) => `${JSON.stringify(m.name)} (${m.id})`).join(', ');

/** A machine value that names no single machine; `candidates` are the machines to pick from. */
export class MachineResolveError extends Error {
  constructor(
    readonly reason: string,
    readonly candidates: MachinesResponse,
  ) {
    super(candidates.length > 0 ? `${reason}: ${machineList(candidates)}` : reason);
  }
}

/**
 * The machine id a `--machine` / MCP `machine` value names: a known id (any
 * case), else the one machine with that exact name, else the one with that
 * name in any case. Names come from other machines through sync, so the error
 * quotes them. An unknown UUID passes through only while no machine is known
 * (the daemon's machine map is still empty): there a correct id must not
 * fail, and anywhere else it is a typo that would silently match nothing.
 */
export function resolveMachine(machines: MachinesResponse, value: string): string {
  const v = value.trim();
  const lower = v.toLowerCase();
  if (machines.some((m) => m.id === lower)) return lower;
  if (machines.length === 0) {
    if (isMachineId(lower)) return lower;
    throw new MachineResolveError(
      `Unknown machine ${JSON.stringify(v)}: no machines are known yet; retry in a few seconds`,
      [],
    );
  }
  for (const matches of [machines.filter((m) => m.name === v), machines.filter((m) => m.name.toLowerCase() === lower)]) {
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) throw new MachineResolveError(`Machine name ${JSON.stringify(v)} is ambiguous; pass the id`, matches);
  }
  throw new MachineResolveError(`Unknown machine ${JSON.stringify(v)}; known machines`, machines);
}

/**
 * The daemon's machine list. A daemon the CLI just started answers health
 * before its machine map is seeded, so an empty list is polled briefly before
 * it counts.
 */
export async function knownMachines(client: ApiClient, waitMs = MACHINES_WAIT_MS): Promise<MachinesResponse> {
  const deadline = Date.now() + waitMs;
  let machines = await client.machines();
  while (machines.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, MACHINES_POLL_MS));
    machines = await client.machines();
  }
  return machines;
}

/** {@link resolveMachine} against {@link knownMachines}; no request without a value. */
export async function machineIdFor(client: ApiClient, value: string | undefined): Promise<string | undefined> {
  return value === undefined ? undefined : resolveMachine(await knownMachines(client), value);
}

export interface SearchArgs {
  query: string;
  project?: string;
  role?: SearchType;
  scope?: SearchScope;
  literal?: boolean;
  limit?: number;
  json?: boolean;
}

export async function querySearch(client: ApiClient, args: SearchArgs): Promise<string> {
  const res = await client.search({
    q: args.query,
    project: args.project,
    type: args.role ?? 'all',
    scope: args.scope ?? 'sessions',
    format: 'plain',
    literal: args.literal,
  });
  if (args.json) return json(res);
  return shapeSearchResults(res, args.limit ?? DEFAULT_LIMIT);
}

export interface SessionsArgs {
  project?: string;
  /** Working directory to scope to; resolved locally to a project id. */
  cwd?: string;
  agent?: string;
  branch?: string;
  surface?: string;
  /** Machine id or name; resolved through {@link resolveMachine}. */
  machine?: string;
  sort?: SessionSort;
  q?: string;
  limit?: number;
  offset?: number;
  json?: boolean;
}

export async function querySessions(client: ApiClient, args: SessionsArgs): Promise<string> {
  const project = args.project ?? (args.cwd ? projectIdForCwd(args.cwd) : undefined);
  const rows = await client.sessions({
    project,
    agent: args.agent,
    branch: args.branch,
    surface: args.surface,
    machine: await machineIdFor(client, args.machine),
    sort: args.sort,
    q: args.q,
    limit: args.limit ?? DEFAULT_LIMIT,
    offset: args.offset,
  });
  if (args.json) return json(rows);
  if (rows.length === 0) return 'No sessions match.';
  return table(
    ['ID', 'AGENT', 'BRANCH', 'TITLE', 'DATE', 'MSGS', 'TOKENS', 'COST'],
    rows.map((s) => [
      s.id,
      s.connectorId,
      s.gitBranch ?? '',
      clip(s.title),
      day(s.startedAt),
      String(s.messageCount),
      fmtTokens(s.totalTokens),
      fmtCost(s.totalCostUsd),
    ]),
    [false, false, false, false, false, true, true, true],
  );
}

export interface SessionArgs {
  offset?: number;
  limit?: number;
  around?: string;
  radius?: number;
  tail?: number;
  maxToolChars?: number;
  redact?: boolean;
  json?: boolean;
}

export async function querySession(client: ApiClient, id: string, args: SessionArgs): Promise<string> {
  const data = await client.session(id, {
    ...resolveWindowArgs(args),
    maxToolChars: args.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS,
  });
  if (args.json) return json(data);
  return shapeSessionMarkdown(data, args.redact ?? false);
}

export async function queryProjects(client: ApiClient, args: { json?: boolean }): Promise<string> {
  const rows = await client.projects();
  if (args.json) return json(rows);
  if (rows.length === 0) return 'No projects indexed.';
  return table(
    ['ID', 'PATH', 'SESSIONS', 'TOKENS', 'COST', 'AGENTS', 'LAST ACTIVE'],
    rows.map((p) => [
      p.id,
      clip(p.cwd),
      String(p.sessionCount),
      fmtTokens(p.totalTokens),
      fmtCost(p.totalCostUsd),
      p.connectorIds.join(','),
      day(p.lastActive),
    ]),
    [false, false, true, true, true, false, false],
  );
}

export interface AnalyticsArgs {
  groupBy?: AnalyticsGroupBy | 'tool' | 'skill';
  project?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  /** Machine id or name; resolved through {@link resolveMachine}. */
  machine?: string;
  json?: boolean;
}

export async function queryAnalytics(client: ApiClient, args: AnalyticsArgs): Promise<string> {
  const groupBy = args.groupBy ?? 'project';
  const machine = await machineIdFor(client, args.machine);
  if (groupBy === 'tool' || groupBy === 'skill') {
    const res = await client.toolUsage({
      kind: groupBy,
      project: args.project,
      from: args.from,
      to: args.to,
      timeZone: args.timeZone,
      machine,
    });
    if (args.json) return json(res);
    return shapeToolUsage(res, groupBy);
  }

  const res = await client.analytics({
    groupBy,
    project: args.project,
    from: args.from,
    to: args.to,
    timeZone: args.timeZone,
    machine,
  });
  if (args.json) return json(res);
  if (res.rows.length === 0) return 'No usage in range.';
  return (
    table(
      ['KEY', 'TOKENS', 'IN', 'OUT', 'COST', 'RESPONSES'],
      res.rows.map((r) => [
        clip(r.key),
        fmtTokens(r.totalTokens),
        fmtTokens(r.inputTokens),
        fmtTokens(r.outputTokens),
        fmtCost(r.costUsd),
        String(r.messageCount),
      ]),
      [false, true, true, true, true, true],
    ) +
    `\n\n${analyticsTotalsLine(res.totals)}`
  );
}

export interface DigestArgs {
  from?: string;
  to?: string;
  timeZone?: string;
  /** Machine id or name; resolved through {@link resolveMachine}. */
  machine?: string;
  json?: boolean;
}

/** Week-in-review digest — the human output IS the shared Markdown renderer,
 *  so the CLI prints exactly what the web "Copy as Markdown" button copies. */
export async function queryDigest(client: ApiClient, args: DigestArgs): Promise<string> {
  const res = await client.digest({
    from: args.from,
    to: args.to,
    timeZone: args.timeZone,
    machine: await machineIdFor(client, args.machine),
  });
  if (args.json) return json(res);
  return digestToMarkdown(res).trimEnd();
}

export interface InsightsArgs {
  agent: string;
  project?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  /** Machine id or name; resolved through {@link resolveMachine}. */
  machine?: string;
  json?: boolean;
}

/** Per-harness insights; the human output is the shared Markdown renderer. */
export async function queryInsights(client: ApiClient, args: InsightsArgs): Promise<string> {
  const res = await client.insights({
    agent: args.agent,
    project: args.project,
    from: args.from,
    to: args.to,
    timeZone: args.timeZone,
    machine: await machineIdFor(client, args.machine),
  });
  if (args.json) return json(res);
  return insightsToMarkdown(res).trimEnd();
}

export interface LiveArgs {
  windowMin?: number;
  full?: boolean;
  json?: boolean;
}

// Same wording as the web Live tab (web/src/pages/live/liveFormat.ts).
function liveStateLabel(s: LiveSession): string {
  switch (s.state) {
    case 'idle':
      return 'Idle';
    case 'working':
      return 'Working';
    case 'tool':
      return s.openTool?.name ? `Running ${s.openTool.name}` : 'Running tool';
    case 'subagents':
      return 'Subagents running';
    case 'ended':
      return 'Ended';
    case 'unknown':
      return 'Unknown';
  }
}

function elapsed(ms: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} m ${sec % 60} s`;
  return `${Math.floor(min / 60)} h ${min % 60} m`;
}

/** Sessions written to within the live window, with the state read off each transcript tail. */
export async function queryLive(client: ApiClient, args: LiveArgs): Promise<string> {
  const windowMin = args.windowMin ?? LIVE_DEFAULT_WINDOW_MINUTES;
  const res = await client.live({ windowMin, detail: args.full && args.json ? 'full' : undefined });
  if (args.json) return json(res);
  const now = Date.now();
  const finished = `${res.finished.length} recently finished`;
  if (res.sessions.length === 0) return `No live sessions in the last ${res.windowMinutes} min.\n${finished}`;
  const rows = res.sessions.map((s) => {
    const since = s.state === 'tool' ? s.openTool?.sinceMs : s.stateSinceMs;
    return [
      liveStateLabel(s),
      since === undefined ? '' : elapsed(since, now),
      s.meta.connectorId,
      clip(s.meta.projectDisplayName),
      clip(s.meta.title),
    ];
  });
  const more = res.truncated > 0 ? `\n+${res.truncated} more live sessions not shown` : '';
  return `${table(['STATE', 'FOR', 'AGENT', 'PROJECT', 'TITLE'], rows)}${more}\n\n${finished}`;
}

export interface ResolveArgs {
  /** Agent session id (e.g. a terminal multiplexer's record of the pane's agent). */
  session?: string;
  /** Working directory; matched to the project at or nearest above it. */
  cwd?: string;
  json?: boolean;
}

/**
 * realpath that never throws: a path that does not exist (yet, or any more) is
 * canonicalized through its deepest existing ancestor, so `/tmp/x/new` and a
 * recorded `/private/tmp/x` still compare equal on macOS.
 */
function canonicalPath(p: string): string {
  let rest = '';
  let cur = p;
  for (;;) {
    try {
      return rest ? join(realpathSync(cur), rest) : realpathSync(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      rest = rest ? join(basename(cur), rest) : basename(cur);
      cur = parent;
    }
  }
}

/** The session behind an id, or undefined when the index has no such session. */
async function sessionById(client: ApiClient, id: string): Promise<SessionMeta | undefined> {
  try {
    // The smallest window: only `meta` is needed, not the thread.
    return (await client.session(id, { limit: 0 })).meta;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return undefined;
    throw err;
  }
}

/**
 * Which session a terminal belongs to: the exact `--session` id when the index
 * knows it, else the project at (or nearest above) `--cwd` and its live
 * session(s), else that project's newest session. Composes existing routes —
 * the matching itself is the pure `agent/resolve.ts`. Every outcome, `none`
 * included, is normal output; only daemon/HTTP failures throw.
 */
export async function resolveSession(client: ApiClient, args: ResolveArgs): Promise<ResolveResult> {
  const exact = args.session ? await sessionById(client, args.session) : undefined;
  if (!exact && !args.cwd) return { match: 'none', project: null, sessions: [] };

  const [projects, live] = await Promise.all([client.projects(), client.live()]);
  if (exact) return resolveById(exact, projects, live.sessions);

  const cwd = args.cwd as string;
  const project = matchProject(projects, isAbsolute(cwd) ? cwd : resolve(cwd), homedir(), canonicalPath);
  if (!project) return resolveByProject(null, live.sessions);
  const anyLive = live.sessions.some((l) => l.meta.projectId === project.id);
  const recent = anyLive
    ? undefined
    : (await client.sessions({ project: project.id, sort: 'recent', limit: 1 }))[0];
  return resolveByProject(project, live.sessions, recent);
}

export async function queryResolve(client: ApiClient, args: ResolveArgs): Promise<string> {
  const res = await resolveSession(client, args);
  if (args.json) return json(res);
  if (res.sessions.length === 0) {
    return res.project ? `none  no session in ${res.project.cwd}` : 'none  no session or project matches';
  }
  const lines = table(
    ['MATCH', 'ID', 'AGENT', 'PROJECT', 'DATE', 'TITLE'],
    res.sessions.map((c) => [
      res.match,
      c.meta.id,
      c.meta.connectorId,
      clip(c.meta.projectDisplayName),
      day(c.meta.endedAt),
      clip(c.meta.title),
    ]),
  ).split('\n');
  // One line per candidate, prefixed by the match kind — no header row, so a
  // shell caller can `cut`/`awk` the output without skipping a line.
  return lines.slice(1).join('\n');
}
