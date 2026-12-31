import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { envDir } from './golden-fixtures/shared.js';
import { readTable, type Row } from './golden.js';
import { sha256 } from './helpers.js';

// Neither Windows nor root lets chmod stop a read.
export const chmodStopsReads = process.platform !== 'win32' && process.getuid?.() !== 0;

const locked: { path: string; mode: number }[] = [];
export function lock(path: string, mode = 0o000): void {
  locked.push({ path, mode: statSync(path).mode & 0o777 });
  chmodSync(path, mode);
}
export function unlock(): void {
  // The last one first, as it may be inside an earlier one that is still open to list.
  for (const { path, mode } of locked.splice(0).reverse()) chmodSync(path, mode);
}

const importServer = async () => ({
  ...(await import('../src/connectors/registry.js')),
  ...(await import('../src/data/indexing/index.js')),
  ...(await import('../src/data/sessions/loader.js')),
  ...(await import('../src/db/duckdb.js')),
  ...(await import('../src/connectors/ndjson-cache.js')),
});
export type Server = Awaited<ReturnType<typeof importServer>>;

/** A new process as far as the server can tell: it remembers nothing but its files. */
export async function startServer(running?: Server): Promise<Server> {
  await running?.closeConnection();
  vi.resetModules();
  return importServer();
}

function cacheOf(agent: string): Record<string, string> {
  const dir = join(envDir('CLAUDESCOPE_HOME'), 'cache', agent);
  if (!existsSync(dir)) return {};
  const names = readdirSync(dir).filter((name) => name.endsWith('.ndjson')).sort();
  return Object.fromEntries(names.map((name) => [name, sha256(readFileSync(join(dir, name)))]));
}

export interface Indexed {
  files: Row[];
  events: Row[];
  sessions: Row[];
  titles: Row[];
  compactions: Row[];
  edits: Row[];
  cache: Record<string, string>;
}

/** Everything that the index holds of each agent. */
export async function indexedOfEach(agents: readonly string[]): Promise<Record<string, Indexed>> {
  // The time that discovery reports of a run includes that of its parent, if it is known.
  const files = await readTable('SELECT connector_id, path, session_id, project_cwd, machine_id FROM files', 'path');
  const events = await readTable('SELECT * FROM events', 'file_path, uuid');
  const sessions = await readTable('SELECT * FROM sessions', 'id');
  const titles = await readTable('SELECT * FROM titles', 'session_id');
  const compactions = await readTable('SELECT * FROM compactions', 'file_path, uuid');
  const edits = await readTable('SELECT * FROM file_edits', 'session_id, uuid');
  const agentOfFile = new Map(files.map((f) => [f.path, f.connector_id]));
  const agentOfSession = new Map(sessions.map((s) => [s.id, s.connector_id]));
  return Object.fromEntries(
    agents.map((agent) => [
      agent,
      {
        files: files.filter((f) => f.connector_id === agent),
        events: events.filter((e) => agentOfFile.get(e.file_path) === agent),
        sessions: sessions.filter((s) => s.connector_id === agent),
        titles: titles.filter((t) => agentOfSession.get(t.session_id) === agent),
        compactions: compactions.filter((c) => agentOfFile.get(c.file_path) === agent),
        edits: edits.filter((e) => agentOfSession.get(e.session_id) === agent),
        cache: cacheOf(agent),
      },
    ]),
  );
}
export const indexedOf = async (agent: string): Promise<Indexed> => (await indexedOfEach([agent]))[agent]!;

/** One pass, in which a load that failed before is tried again. */
export async function passOf(server: Server): Promise<{ reindexed: number; failed: number }> {
  server.expireFailedLoadBackoffForTests();
  const { reindexed, failed } = await server.reindex();
  return { reindexed, failed };
}
/** The passes that the server does until nothing is left to read. */
export async function settle(server: Server): Promise<void> {
  await passOf(server);
  for (let i = 0; i < 5 && server.hasOutdatedFiles(); i++) await passOf(server);
}
