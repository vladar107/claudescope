import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  SyncApiError,
  SyncMove,
  SyncPurgeResponse,
  SyncResponse,
  SyncRunStartedResponse,
  SyncStorage,
  SyncStorageCreatedResponse,
} from '@claudescope/shared';
import { getKnownMachines } from '../data/projects/machines.js';
import { isMachineId, localMachine } from '../machine.js';
import { syncPullIntervalMs, syncPushIntervalMs } from '../settings.js';
import { saveSecretAccessKey, secretAccessKey, syncReadiness } from '../sync/config.js';
import {
  deleteDownloadedData,
  forgetMachine,
  getSyncStatus,
  isKept,
  isPurging,
  pullNow,
  pullStorage,
  purgeNow,
  pushNow,
  pushStorage,
  rearmSyncTimers,
  removeStorage,
  unforgetMachine,
} from '../sync/scheduler.js';
import { setCredentials, setProjectStorage, setupPassphrase, type SetupErrorCode } from '../sync/setup.js';
import {
  createStorage,
  envFieldsOf,
  keptMirrors,
  loadSyncPrefs,
  projectStorages,
  syncStorage,
  syncStorages,
  updateStorage,
  type SaveStorageResult,
} from '../sync/storages.js';

const SETUP_ERROR_STATUS: Record<SetupErrorCode, number> = {
  'invalid-passphrase': 400,
  'wrong-passphrase': 400,
  'not-configured': 409,
  'not-initialized': 409,
  'kdf-mismatch': 409,
  busy: 409,
  'bucket-invalid': 409,
  'bucket-too-new': 409,
  s3: 502,
  'local-io': 500,
};

function describeStorages(): SyncStorage[] {
  const machines = getKnownMachines();
  return syncStorages().map((storage) => {
    const missing = syncReadiness(storage.id);
    const secret = secretAccessKey(storage.id);
    return {
      ...storage,
      envFields: envFieldsOf(storage.id),
      secretSet: secret !== null,
      secretFromEnv: secret?.source === 'env',
      keysSet: !missing.includes('passphrase'),
      missing,
      forgotten: loadSyncPrefs(storage.id).forgotten.map((id) => {
        const name = machines.get(id)?.name;
        return name ? { id, name } : { id };
      }),
      status: getSyncStatus(storage.id),
    };
  });
}

function movesOf(storages: SyncStorage[], assigned: ReadonlyMap<string, string>): SyncMove[] {
  const moves: SyncMove[] = [];
  for (const { id: from, status } of storages) {
    const leaving = new Map(status.leaving.map((l) => [l.cwd, l]));
    for (const cwd of new Set([...status.uploaded, ...leaving.keys()])) {
      const to = assigned.get(cwd);
      if (to === undefined || to === from) continue;
      const left = leaving.get(cwd);
      moves.push({
        cwd,
        from,
        to,
        state: 'uploading',
        ...(left ? { filesLeft: left.filesLeft, sharedFiles: left.sharedFiles } : {}),
      });
    }
    for (const { cwd, at, unknownFiles } of status.moved) {
      const to = assigned.get(cwd);
      if (to === undefined || to === from || leaving.has(cwd)) continue;
      moves.push({ cwd, from, to, state: at === undefined ? 'deleting' : 'done', unknownFiles, ...(at ? { at } : {}) });
    }
  }
  return moves;
}

function buildSyncResponse(): SyncResponse {
  const storages = describeStorages();
  const assigned = projectStorages();
  const known = new Set(storages.map((s) => s.id));
  return {
    machineId: localMachine().id,
    pushIntervalMs: syncPushIntervalMs(),
    pullIntervalMs: syncPullIntervalMs(),
    storages,
    kept: keptMirrors(),
    projects: [...assigned].filter(([, storage]) => known.has(storage)).map(([cwd, storage]) => ({ cwd, storage })),
    moves: movesOf(storages, assigned),
  };
}

function objectBody(body: unknown): Record<string, unknown> | null {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function fail(reply: FastifyReply, status: number, body: SyncApiError): undefined {
  void reply.code(status).send(body);
  return undefined;
}

function notReady(id: string): SyncApiError | null {
  const missing = syncReadiness(id);
  return missing.length > 0 ? { error: 'not-configured', missing } : null;
}

/** Answers for the caller when it returns undefined. */
function failedSave(reply: FastifyReply, result: SaveStorageResult): result is Exclude<SaveStorageResult, { ok: true }> {
  if (result.ok) return false;
  if (result.error === 'invalid-storage') fail(reply, 400, { error: result.error, fields: result.fields });
  else fail(reply, result.error === 'unknown-storage' ? 404 : 409, { error: result.error });
  return true;
}

/** The stored id that equals the one in the URL, so that no text of a request gets into a file path. */
function storageId(param: string): string {
  return [...syncStorages(), ...keptMirrors()].find((s) => s.id === param)?.id ?? '';
}

type StorageParams = { Params: { id: string } };
type MachineParams = { Params: { id: string; machineId: string } };

export async function registerSyncRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/sync', async (): Promise<SyncResponse> => buildSyncResponse());

  app.post('/api/sync/push', async (_req, reply): Promise<SyncRunStartedResponse | undefined> => {
    const ready = syncStorages().filter((s) => !notReady(s.id));
    if (ready.length === 0) return fail(reply, 409, { error: 'not-configured' });
    void pushNow();
    void reply.code(202);
    return { started: true };
  });

  app.post('/api/sync/pull', async (_req, reply): Promise<SyncRunStartedResponse | undefined> => {
    const ready = syncStorages().filter((s) => !notReady(s.id));
    if (ready.length === 0) return fail(reply, 409, { error: 'not-configured' });
    if (!ready.some((s) => s.download)) return fail(reply, 409, { error: 'download-off' });
    void pullNow();
    void reply.code(202);
    return { started: true };
  });

  app.put('/api/sync/projects', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    const from = typeof body.cwd === 'string' ? projectStorages().get(body.cwd) : undefined;
    for (const id of [from, body.storage]) {
      if (typeof id === 'string' && isPurging(id)) return fail(reply, 409, { error: 'purge-running' });
    }
    const result = setProjectStorage(body.cwd, body.storage);
    if ('error' in result) return fail(reply, result.error === 'unknown-storage' ? 404 : 400, { error: result.error });
    return buildSyncResponse();
  });

  app.post('/api/sync/storages', async (req, reply): Promise<SyncStorageCreatedResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    const result = createStorage(body);
    if (failedSave(reply, result)) return undefined;
    // Never send an earlier storage's secret to this one.
    saveSecretAccessKey(null, result.id);
    rearmSyncTimers();
    void reply.code(201);
    return { ...buildSyncResponse(), created: result.id };
  });

  app.put<StorageParams>('/api/sync/storages/:id', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    const result = updateStorage(storageId(req.params.id), body);
    if (failedSave(reply, result)) return undefined;
    if (body.download !== undefined) rearmSyncTimers();
    return buildSyncResponse();
  });

  app.delete<StorageParams>('/api/sync/storages/:id', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (typeof body?.deleteDownloaded !== 'boolean') return fail(reply, 400, { error: 'invalid-body' });
    const result = await removeStorage(storageId(req.params.id), { deleteDownloaded: body.deleteDownloaded });
    if (!result.ok) return fail(reply, result.error === 'unknown-storage' ? 404 : 409, { error: result.error });
    return buildSyncResponse();
  });

  await app.register(async (one) => {
    one.addHook<StorageParams>('preHandler', async (req, reply) => {
      const id = storageId(req.params.id);
      if (syncStorage(id) || (isKept(id) && req.routeOptions.url?.endsWith('/mirror/delete'))) return;
      const error: SyncApiError = { error: 'unknown-storage' };
      await reply.code(404).send(error);
    });

    one.post<StorageParams>('/push', async (req, reply): Promise<SyncRunStartedResponse | undefined> => {
      const blocked = notReady(storageId(req.params.id));
      if (blocked) return fail(reply, 409, blocked);
      void pushStorage(storageId(req.params.id));
      void reply.code(202);
      return { started: true };
    });

    one.post<StorageParams>('/pull', async (req, reply): Promise<SyncRunStartedResponse | undefined> => {
      const id = storageId(req.params.id);
      const blocked = notReady(id);
      if (blocked) return fail(reply, 409, blocked);
      if (!syncStorage(id)?.download) return fail(reply, 409, { error: 'download-off' });
      void pullStorage(id);
      void reply.code(202);
      return { started: true };
    });

    one.put<StorageParams>('/credentials', async (req, reply): Promise<SyncResponse | undefined> => {
      const body = objectBody(req.body);
      if (!body) return fail(reply, 400, { error: 'invalid-body' });
      const result = setCredentials(body.secretAccessKey, storageId(req.params.id));
      if ('error' in result) return fail(reply, 400, { error: result.error });
      return buildSyncResponse();
    });

    one.post<StorageParams>('/passphrase', async (req, reply): Promise<SyncResponse | undefined> => {
      const body = objectBody(req.body);
      if (!body) return fail(reply, 400, { error: 'invalid-body' });
      const id = storageId(req.params.id);
      const result = await setupPassphrase({ passphrase: body.passphrase, create: body.create }, id);
      if ('error' in result) {
        const error: SyncApiError = { error: result.error };
        if (result.error === 's3' && result.syncError) error.syncError = result.syncError;
        if (result.error === 'not-configured') error.missing = syncReadiness(id);
        return fail(reply, SETUP_ERROR_STATUS[result.error], error);
      }
      void reply.code(result.status === 'created' ? 201 : 200);
      return buildSyncResponse();
    });

    one.post<MachineParams>('/machines/:machineId/forget', async (req, reply): Promise<SyncResponse | undefined> => {
      const result = forgetMachine(req.params.machineId, storageId(req.params.id));
      if (!result.ok) return fail(reply, result.error === 'invalid-id' ? 400 : 409, { error: result.error });
      void reply.code(202);
      return buildSyncResponse();
    });

    one.delete<MachineParams>('/machines/:machineId/forget', async (req, reply): Promise<SyncResponse | undefined> => {
      if (!isMachineId(req.params.machineId)) return fail(reply, 400, { error: 'invalid-id' });
      unforgetMachine(req.params.machineId, storageId(req.params.id));
      return buildSyncResponse();
    });

    one.post<StorageParams>('/uploads/purge', async (req, reply): Promise<SyncPurgeResponse | undefined> => {
      const id = storageId(req.params.id);
      const blocked = notReady(id);
      if (blocked) return fail(reply, 409, blocked);
      const outcome = await purgeNow(id);
      if (outcome.ok) return { ...buildSyncResponse(), purged: outcome.result };
      if (outcome.error === 'not-configured') {
        return fail(reply, 409, { error: 'not-configured', missing: syncReadiness(id) });
      }
      if (outcome.error === 'incomplete') return fail(reply, 409, { error: 'purge-incomplete' });
      const { syncError } = outcome;
      if (['s3', 'network', 'certificate'].includes(syncError.code)) return fail(reply, 502, { error: 's3', syncError });
      return fail(reply, 500, { error: 'purge-failed' });
    });

    one.post<StorageParams>('/mirror/delete', async (req, reply): Promise<SyncResponse | undefined> => {
      const result = await deleteDownloadedData(storageId(req.params.id));
      if (!result.ok) return fail(reply, 409, { error: result.error });
      return buildSyncResponse();
    });
  }, { prefix: '/api/sync/storages/:id' });
}
