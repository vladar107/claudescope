import {
  chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { closeDatabaseCopies } from './close-database-copies.js';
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

// Windows gives a folder the size 0, and a read of 0 bytes does not fail.
export const folderStopsReads = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'folder-read-'));
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    const { size } = fstatSync(fd);
    readSync(fd, Buffer.alloc(size), 0, size, 0);
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true });
  }
})();

/** Puts a folder in the place of a file: it can be opened, but a read of it fails. The folder around it looks unchanged. */
export async function whileReadFails(path: string, run: (repair: () => void) => Promise<void>): Promise<void> {
  const around = dirname(path);
  const { atime, mtime } = statSync(around);
  let broken = true;
  const repair = (): void => {
    if (!broken) return;
    broken = false;
    rmSync(path, { recursive: true });
    renameSync(`${path}.aside`, path);
    utimesSync(around, atime, mtime);
  };
  renameSync(path, `${path}.aside`);
  mkdirSync(path);
  utimesSync(around, atime, mtime);
  try {
    await run(repair);
  } finally {
    repair();
  }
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
  closeDatabaseCopies();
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
