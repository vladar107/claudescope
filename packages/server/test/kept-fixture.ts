import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { KeptResponse, SessionDetailResponse, SessionMeta } from '@claudescope/shared';
import type { AgentConnector, SourceRoot, SyncFiles } from '../src/connectors/types.js';
import { envDir, putLines, sandboxHome } from './golden-fixtures/shared.js';
import { closeDatabaseCopies } from './close-database-copies.js';
import { normalise } from './golden.js';
import { sha256 } from './helpers.js';
import { passOf, startServer, type Server } from './unreadable-fixture.js';

export const KEPT = join(envDir('CLAUDESCOPE_HOME'), 'kept');
export const SETTINGS = join(envDir('CLAUDESCOPE_HOME'), 'settings.json');
export const DAY = 86_400_000;

/** The folders of the agents and of the app in the sandbox. */
export const SANDBOX_DIRS = ['.claude', '.codex', '.junie', '.pi', '.copilot', '.grok', '.freehand', '.gemini', '.local', '.claudescope'];
export function emptySandbox(): void {
  for (const dir of SANDBOX_DIRS) rmSync(join(sandboxHome(), dir), { recursive: true, force: true });
}

export const keep = (on: boolean): void => {
  if (on) process.env.CLAUDESCOPE_KEEP_DELETED_SESSIONS = '1';
  else delete process.env.CLAUDESCOPE_KEEP_DELETED_SESSIONS;
};
/** The settings as they are in a new installation. */
export function forgetKeepSettings(): void {
  for (const name of ['DELETED_SESSIONS', 'MAX_AGE_DAYS', 'MAX_SIZE_MB']) delete process.env[`CLAUDESCOPE_KEEP_${name}`];
}

export interface World {
  server: Server;
  app: FastifyInstance;
}

/** A new process as far as the server can tell. It has not looked at any file yet. */
export async function start(running?: World): Promise<World> {
  await running?.app.close();
  const server = await startServer(running?.server);
  const { registerRoutes } = await import('../src/routes/index.js');
  const { DUCKDB_PATH } = await import('../src/config.js');
  if (existsSync(DUCKDB_PATH)) {
    await (await import('../src/data/projects/machines.js')).seedKnownMachines();
    await (await import('../src/data/kept/sessions.js')).seedKeptSessions();
    await (await import('../src/data/projects/links.js')).seedProjectLinks();
  }
  const app = Fastify();
  await registerRoutes(app);
  await app.ready();
  return { server, app };
}
export async function stop(world: World): Promise<void> {
  await world.app.close();
  await world.server.closeConnection();
  closeDatabaseCopies();
}

/** The passes that the server does until none is owed. */
export async function settle({ server }: World, afterPass?: (pass: number) => Promise<void>): Promise<void> {
  const owed = (): boolean => server.hasOutdatedFiles() || server.hasUnscannedFiles() || server.hasKeptWork();
  for (let n = 1; n === 1 || owed(); n++) {
    if (n > 100) throw new Error('the passes never end');
    await passOf(server);
    await afterPass?.(n);
  }
}

export async function get<T>({ app }: World, url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
  return res.json() as T;
}
export const keptState = (world: World): Promise<KeptResponse> => get(world, '/api/kept');
export const sessionsOf = async (world: World): Promise<SessionMeta[]> =>
  (await get<SessionMeta[]>(world, '/api/sessions?limit=1000')).sort((a, b) => (a.id < b.id ? -1 : 1));
export const sessionIds = async (world: World): Promise<string[]> => (await sessionsOf(world)).map((s) => s.id);
export const keptIds = async (world: World): Promise<string[]> => (await sessionsOf(world)).filter((s) => s.kept).map((s) => s.id);
export const detailOf = (world: World, id: string): Promise<SessionDetailResponse> => get(world, `/api/sessions/${encodeURIComponent(id)}`);

export interface Shown {
  list: Record<string, SessionMeta>;
  details: Record<string, SessionDetailResponse>;
  projects: unknown;
}
/** What a user sees of every session. */
export async function shown(world: World): Promise<Shown> {
  const sessions = await sessionsOf(world);
  const details: Shown['details'] = {};
  for (const { id } of sessions) details[id] = await detailOf(world, id);
  return normalise({ list: Object.fromEntries(sessions.map((s) => [s.id, s])), details, projects: await get(world, '/api/projects') }) as Shown;
}
/** The same, when the agents have deleted some of the sessions. */
export function withKept(before: Shown, isKept: (meta: SessionMeta) => boolean): Shown {
  const mark = (meta: SessionMeta): SessionMeta => (isKept(meta) ? { ...meta, kept: true } : meta);
  return {
    ...before,
    list: Object.fromEntries(Object.entries(before.list).map(([id, meta]) => [id, mark(meta)])),
    details: Object.fromEntries(
      Object.entries(before.details).map(([id, { resume, ...detail }]) => [
        id,
        { ...detail, meta: mark(detail.meta), ...(resume && !isKept(detail.meta) ? { resume } : {}) },
      ]),
    ),
  };
}

export type Synced = AgentConnector & { sync: SyncFiles };
export const syncedConnectors = ({ server }: World): Synced[] => server.connectors.filter((c): c is Synced => c.sync !== undefined);

export interface Transcript {
  connector: Synced;
  root: SourceRoot;
  path: string;
  companions: string[];
}
export const transcriptsOf = (world: World): Transcript[] =>
  syncedConnectors(world).flatMap((connector) =>
    connector.roots().flatMap((root) =>
      connector.discover(root).map(({ path }) => ({ connector, root, path, companions: connector.sync.companions(path, root) })),
    ),
  );
export const keptPathOf = ({ connector, root }: Pick<Transcript, 'connector' | 'root'>, path: string): string =>
  join(KEPT, connector.id, root.name, path.slice(root.path.length + 1));

export function filesBelow(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

export interface Fact {
  ino: bigint;
  mode: bigint;
  mtimeNs: bigint;
  content: string;
}
export function factOf(path: string): Fact {
  const { ino, mode, mtimeNs } = lstatSync(path, { bigint: true });
  return { ino, mode, mtimeNs, content: sha256(readFileSync(path)) };
}
export const factsOf = (paths: string[]): Record<string, Fact> => Object.fromEntries(paths.map((path) => [path, factOf(path)]));

/** One transcript with its companions, and the folders that are empty without them. */
export function deleteTranscript({ root, path, companions }: Transcript): void {
  for (const file of [...companions, path]) {
    rmSync(file);
    for (let dir = dirname(file); dir !== root.path && readdirSync(dir).length === 0; dir = dirname(dir)) rmdirSync(dir);
  }
}

/** The turns of a session page in their order, with those of each subagent. */
export const turnsOf = ({ thread, subagents }: SessionDetailResponse): unknown => ({
  main: thread.map((t) => t.uuid),
  runs: Object.fromEntries(subagents.map((r) => [r.agentId, r.thread.map((t) => t.uuid)])),
});

/** Everything below the source folders of the agents whose sessions can be kept, as if the agents had cleaned up. */
export function deleteSources(world: World): void {
  for (const connector of syncedConnectors(world)) {
    for (const { path } of connector.roots()) {
      if (existsSync(path)) for (const name of readdirSync(path)) rmSync(join(path, name), { recursive: true });
    }
  }
}

const iso = (sec: number): string => new Date(Date.UTC(2026, 6, 1, 10, 0, sec)).toISOString();

export function claudeRows(sessionId: string, texts: string[], extra: Record<string, unknown> = {}): Record<string, unknown>[] {
  const id = (i: number): string => `${sessionId}-${String(extra.agentId ?? 'main')}-${i}`;
  return texts.map((text, i) => ({
    sessionId, cwd: '/tmp/keptproj', isSidechain: false, uuid: id(i), parentUuid: i === 0 ? null : id(i - 1), timestamp: iso(i), ...extra,
    ...(i % 2 === 0
      ? { type: 'user', message: { role: 'user', content: text } }
      : {
          type: 'assistant',
          message: { role: 'assistant', id: `msg-${id(i)}`, model: 'claude-opus-4-8', content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 10 } },
        }),
  }));
}
export const claudePath = (sessionId: string, project = '-tmp-keptproj'): string =>
  join(envDir('CLAUDE_PROJECTS_DIR'), project, `${sessionId}.jsonl`);
export const writeClaude = (sessionId: string, texts = [`prompt of ${sessionId}`, 'done']): string =>
  putLines(claudePath(sessionId), claudeRows(sessionId, texts));
export const claudeRunPath = (sessionId: string, agentId: string): string =>
  join(dirname(claudePath(sessionId)), sessionId, 'subagents', `agent-${agentId}.jsonl`);
export function writeClaudeRun(sessionId: string, agentId: string): string {
  const path = putLines(claudeRunPath(sessionId, agentId), claudeRows(sessionId, [`task of ${agentId}`, `report of ${agentId}`], { isSidechain: true, agentId }));
  writeFileSync(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'scout', description: `run ${agentId}` }));
  return path;
}
export const keptClaude = (path: string): string => join(KEPT, 'claude-code', 'projects', path.slice(envDir('CLAUDE_PROJECTS_DIR').length + 1));
