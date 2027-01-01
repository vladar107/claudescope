import { afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeSummaries } from './antigravity-summaries-fixture.js';
import { addNames } from './codex-names-fixture.js';
import { startFakeS3, type FakeRequest, type FakeS3 } from './fake-s3.js';
import { DEFAULT_ROOT, sandboxEnv, writeAgentSession, type Sandbox, type SyncedAgent } from './mirror-fixture.js';
import { reassemble, requireManifest } from './sync-bucket-reader.js';
import { floorKdf, hex, isSegmentPut, relTo } from './sync-upload-fixture.js';
import type { KdfParams, SyncKeys } from '../src/sync/envelope.js';
import type { UploadState } from '../src/sync/upload-state.js';

const MACHINE_ENV = [
  'CLAUDE_PROJECTS_DIR',
  'CODEX_SESSIONS_DIR',
  'JUNIE_SESSIONS_DIR',
  'PI_SESSIONS_DIR',
  'COPILOT_SESSIONS_DIR',
  'GROK_SESSIONS_DIR',
  'FREEHAND_SESSIONS_DIR',
  'ANTIGRAVITY_CLI_DIR',
  'DUCKDB_PATH',
  'CLAUDESCOPE_HOME',
] as const;

const SHARED_FILES: Partial<Record<SyncedAgent, string[]>> = {
  codex: ['session_index.jsonl'],
  junie: ['index.jsonl'],
  antigravity: ['history.jsonl', 'conversation_summaries.jsonl'],
};

export interface Server {
  fake: FakeS3;
  keys: SyncKeys;
  params: KdfParams;
}

const servers: FakeS3[] = [];
const machines: Machine[] = [];

afterAll(async () => {
  for (const m of machines) await m.close();
  await Promise.all(servers.map((s) => s.close().catch(() => undefined)));
});

/** Each server has a passphrase of its own, so an object copied without being encrypted again does not open. */
export async function newServer(label: string): Promise<Server> {
  const { initBucket } = await import('../src/sync/format.js');
  const { S3Client } = await import('../src/sync/s3.js');
  const fake = await startFakeS3({ bucket: `bucket-${label}-${hex()}` });
  servers.push(fake);
  const client = new S3Client({
    endpoint: fake.endpoint,
    region: fake.region,
    bucket: fake.bucket,
    accessKeyId: fake.accessKeyId,
    secretAccessKey: fake.secretAccessKey,
  });
  const init = await initBucket(client, `passphrase of ${label}`, { kdf: floorKdf() });
  if (init.status !== 'created') throw new Error('the bucket exists already');
  return { fake, keys: init.keys, params: init.params };
}

export interface Session {
  agent: SyncedAgent;
  id: string;
  cwd: string;
  prompt: string;
  path: string;
  relPath: string;
}

async function loadModules() {
  const [indexing, duckdb, machine, config, scheduler, storages, uploadState, mirrorDirs, status] = await Promise.all([
    import('../src/data/indexing/index.js'),
    import('../src/db/duckdb.js'),
    import('../src/machine.js'),
    import('../src/sync/config.js'),
    import('../src/sync/scheduler.js'),
    import('../src/sync/storages.js'),
    import('../src/sync/upload-state.js'),
    import('../src/mirror-dirs.js'),
    import('../src/sync/status.js'),
  ]);
  return { indexing, duckdb, machine, config, scheduler, storages, uploadState, mirrorDirs, status };
}

type Modules = Awaited<ReturnType<typeof loadModules>>;

/** Opens a machine with a home, sources and an index of its own. One process can hold several. */
export async function openMachine(label: string): Promise<Machine> {
  const box = sandboxEnv(`claudescope-${label}-`);
  const env = Object.fromEntries(MACHINE_ENV.map((name) => [name, process.env[name]!]));
  vi.resetModules();
  const machine = new Machine(box, env, await loadModules());
  machines.push(machine);
  return machine;
}

export class Machine {
  readonly id: string;

  constructor(
    readonly box: Sandbox,
    private readonly env: Record<string, string>,
    readonly src: Modules,
  ) {
    this.id = src.machine.localMachine().id;
    src.scheduler.resetSyncSchedulerForTests();
  }

  /** The settings and the sources are read from the environment on every call. */
  enter(): Modules {
    Object.assign(process.env, this.env);
    return this.src;
  }

  addStorage(server: Server, opts: { download?: boolean; name?: string } = {}): string {
    const { storages, config } = this.enter();
    const { fake, keys, params } = server;
    const created = storages.createStorage({
      name: opts.name ?? fake.bucket,
      endpoint: fake.endpoint,
      bucket: fake.bucket,
      region: fake.region,
      accessKeyId: fake.accessKeyId,
      download: opts.download ?? false,
    });
    if (!created.ok) throw new Error(`the storage was refused: ${JSON.stringify(created)}`);
    config.saveSecretAccessKey(fake.secretAccessKey, created.id);
    config.saveKeys({ endpoint: fake.endpoint, bucket: fake.bucket }, keys, params);
    return created.id;
  }

  assign(cwd: string, storage: string | null): void {
    this.enter().storages.assignProject(cwd, storage);
  }

  write(agent: SyncedAgent, cwd: string, label = 'session'): Session {
    const id = agent === 'junie' ? `session-${randomUUID()}` : randomUUID();
    const prompt = `${label}-prompt-${hex(6)}`;
    const root = this.box.localRoots[agent];
    const path = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
    if (agent === 'antigravity') writeSummaries(root, [{ id, title: `title of ${prompt}`, workspace: [cwd] }]);
    if (agent === 'codex') addNames(root, [id, `title of ${prompt}`]);
    return { agent, id, cwd, prompt, path, relPath: relTo(root, path) };
  }

  /** Runs a whole pass over what is on disk now. */
  async reindex(): Promise<void> {
    const { indexing } = this.enter();
    while (indexing.isReindexInFlight()) await indexing.reindex().catch(() => undefined);
    await indexing.reindex();
  }

  async rebuild(): Promise<void> {
    await this.reindex();
    await this.src.indexing.rebuildIndex();
  }

  async push(): Promise<void> {
    await this.enter().scheduler.pushNow();
  }

  async pull(): Promise<void> {
    await this.enter().scheduler.pullNow();
    await this.reindex();
  }

  status(storage: string) {
    return this.enter().scheduler.getSyncStatus(storage);
  }

  mirrorOf(storage: string): string {
    return this.src.mirrorDirs.mirrorDirOf(storage);
  }

  statePath(server: Server): string {
    const { endpoint, bucket } = server.fake;
    return this.src.uploadState.uploadStatePath({ endpoint, bucket }, this.id);
  }

  readState(server: Server): UploadState {
    return this.src.uploadState.loadUploadState(this.statePath(server));
  }

  async rows(sql: string): Promise<Record<string, unknown>[]> {
    const { duckdb } = this.enter();
    return duckdb.queryRows(await duckdb.getConnection(), sql);
  }

  /** What the lists and the usage show, without what differs between machines. */
  async sessions(ids?: readonly string[]): Promise<Record<string, unknown>[]> {
    const where = ids ? `WHERE id IN (${ids.map((id) => `'${id}'`).join(', ')})` : '';
    return this.rows(
      `SELECT id, connector_id, project_cwd, title, message_count, total_tokens, total_cost_usd, size_bytes
         FROM sessions ${where} ORDER BY id`,
    );
  }

  /** Rows that a session has from more than one file would count twice, whatever its row says. */
  async usage(ids?: readonly string[]): Promise<Record<string, unknown>> {
    const where = ids ? `AND session_id IN (${ids.map((id) => `'${id}'`).join(', ')})` : '';
    const [row] = await this.rows(
      `SELECT count(*) AS events, count(DISTINCT file_path) AS files,
              sum(input_tokens) FILTER (WHERE usage_canonical) AS input_tokens
         FROM events WHERE true ${where}`,
    );
    return row!;
  }

  /** As after a kill: nothing of the process is left but what `state` holds of the files. */
  restart(state?: string): void {
    const { scheduler, config } = this.enter();
    if (state !== undefined) {
      rmSync(config.SYNC_STATE_DIR, { recursive: true, force: true });
      cpSync(state, config.SYNC_STATE_DIR, { recursive: true });
    }
    scheduler.resetSyncSchedulerForTests();
  }

  saveStateTo(dir: string): void {
    rmSync(dir, { recursive: true, force: true });
    cpSync(this.src.config.SYNC_STATE_DIR, dir, { recursive: true });
  }

  async close(): Promise<void> {
    const { indexing, duckdb, scheduler } = this.enter();
    scheduler.stopSyncScheduler();
    while (indexing.isReindexInFlight()) await indexing.reindex().catch(() => undefined);
    await duckdb.closeConnection();
    rmSync(this.box.work, { recursive: true, force: true });
  }
}

const hasManifest = (server: Server, machineId: string): boolean =>
  server.fake.objects.has(`v1/machines/${machineId}/manifest`);

/** The text of an uploaded file, or null when the storage does not hold all of it. */
export function uploadedText(server: Server, machineId: string, agent: SyncedAgent, relPath: string): string | null {
  if (!hasManifest(server, machineId)) return null;
  const entry = requireManifest(server.fake, server.keys, machineId).files.find(
    (f) => f.agent === agent && f.root === DEFAULT_ROOT[agent] && f.relPath === relPath,
  );
  if (!entry) return null;
  try {
    return reassemble(server.fake, server.keys, machineId, entry).toString('utf8');
  } catch {
    return null;
  }
}

/** Whether a reader gets the whole session: its transcript, and its lines in the files that sessions share. */
export function holds(server: Server, machineId: string, s: Session): boolean {
  if (!uploadedText(server, machineId, s.agent, s.relPath)?.includes(s.prompt)) return false;
  return (SHARED_FILES[s.agent] ?? []).every((name) => uploadedText(server, machineId, s.agent, name)?.includes(s.id));
}

export function uploadedPaths(server: Server, machineId: string): string[] {
  if (!hasManifest(server, machineId)) return [];
  return requireManifest(server.fake, server.keys, machineId)
    .files.map((f) => f.relPath)
    .sort();
}

/** Objects of the machine that its manifest does not name. */
export function strayObjects(server: Server, machineId: string): string[] {
  const named = new Set(
    hasManifest(server, machineId)
      ? requireManifest(server.fake, server.keys, machineId).files.flatMap((f) => f.segments.map((s) => s.id))
      : [],
  );
  const prefix = `v1/machines/${machineId}/seg/`;
  return [...server.fake.objects.keys()].filter((k) => k.startsWith(prefix) && !named.has(k.slice(prefix.length)));
}

export const segmentUploads = (server: Server): number => server.fake.requests.filter(isSegmentPut).length;

/** Every request fails until the returned function is called. */
export function takeDown(server: Server, match: (r: FakeRequest) => boolean = () => true): () => void {
  server.fake.onRequest = (r) => {
    if (match(r)) throw new Error('the server is down');
  };
  return () => {
    server.fake.onRequest = undefined;
  };
}

export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relTo(dir, join(e.parentPath, e.name)))
    .sort();
}

/** The names and the text of everything in a directory. */
export const textUnder = (dir: string): string =>
  filesUnder(dir)
    .map((f) => `${f}\n${readFileSync(join(dir, f), 'latin1')}`)
    .join('\n');

export const traces = (s: Session): string[] => [s.cwd, s.id, s.prompt, s.cwd.replace(/[^a-zA-Z0-9]/g, '-')];
