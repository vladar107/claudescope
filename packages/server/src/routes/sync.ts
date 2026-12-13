/**
 * Sync API: status, setup, and actions for cross-machine sync.
 *
 * - `GET /api/sync` — the {@link SyncResponse}; secrets appear only as booleans.
 * - `POST /api/sync/push`, `POST /api/sync/pull` — 202; the run goes on in the
 *   background and its outcome lands in the status.
 * - `PUT /api/sync/credentials` — save or clear the S3 secret access key.
 * - `POST /api/sync/passphrase` — open the bucket (200) or initialise it (201).
 * - `PUT /api/sync/projects` — replace the opted-in projects.
 * - `POST /api/sync/machines/:id/forget` — 202; the mirror goes in the background.
 * - `DELETE /api/sync/machines/:id/forget` — pull the machine again.
 * - `POST /api/sync/mirror/delete` — remove every downloaded machine.
 * - `POST /api/sync/uploads/purge` — switch every project off, then delete
 *   everything this machine uploaded; answers once the bucket is clean.
 *
 * Every 200/201/202 carrying a body (except push/pull) returns the fresh
 * {@link SyncResponse}. Every error body is `{ error: <fixed code>, ... }`:
 * request bodies carry the passphrase or the S3 secret, so none is ever
 * echoed or logged, and neither is a raw error text.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SyncApiError, SyncPurgeResponse, SyncResponse, SyncRunStartedResponse } from '@claudescope/shared';
import { getKnownMachines } from '../data/index.js';
import { isMachineId, localMachine } from '../machine.js';
import { syncDownload, syncPullIntervalMs, syncPushIntervalMs } from '../settings.js';
import { loadSyncPrefs, syncReadiness, syncTarget } from '../sync/config.js';
import {
  deleteDownloadedData,
  forgetMachine,
  getSyncStatus,
  isPurging,
  pullNow,
  purgeNow,
  pushNow,
  unforgetMachine,
} from '../sync/scheduler.js';
import { setCredentials, setProjects, setupPassphrase, type SetupErrorCode } from '../sync/setup.js';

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

function buildSyncResponse(): SyncResponse {
  const target = syncTarget();
  const prefs = loadSyncPrefs();
  const machines = getKnownMachines();
  const missing = syncReadiness();
  return {
    machineId: localMachine().id,
    target: target
      ? { endpoint: target.endpoint, region: target.region, bucket: target.bucket, accessKeyId: target.accessKeyId }
      : null,
    secretSet: !missing.includes('secretAccessKey'),
    keysSet: !missing.includes('passphrase'),
    missing,
    download: syncDownload(),
    pushIntervalMs: syncPushIntervalMs(),
    pullIntervalMs: syncPullIntervalMs(),
    projects: prefs.projects,
    forgotten: prefs.forgotten.map((id) => {
      const name = machines.get(id)?.name;
      return name ? { id, name } : { id };
    }),
    status: getSyncStatus(),
  };
}

function objectBody(body: unknown): Record<string, unknown> | null {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function fail(reply: FastifyReply, status: number, body: SyncApiError): undefined {
  void reply.code(status).send(body);
  return undefined;
}

/** 409 when sync can't run yet; null when it can. */
function notReady(): SyncApiError | null {
  const missing = syncReadiness();
  return missing.length > 0 ? { error: 'not-configured', missing } : null;
}

export async function registerSyncRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/sync', async (): Promise<SyncResponse> => buildSyncResponse());

  app.post('/api/sync/push', async (_req, reply): Promise<SyncRunStartedResponse | undefined> => {
    const blocked = notReady();
    if (blocked) return fail(reply, 409, blocked);
    void pushNow();
    void reply.code(202);
    return { started: true };
  });

  app.post('/api/sync/pull', async (_req, reply): Promise<SyncRunStartedResponse | undefined> => {
    const blocked = notReady();
    if (blocked) return fail(reply, 409, blocked);
    if (!syncDownload()) return fail(reply, 409, { error: 'download-off' });
    void pullNow();
    void reply.code(202);
    return { started: true };
  });

  app.put('/api/sync/credentials', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    const result = setCredentials(body.secretAccessKey);
    if ('error' in result) return fail(reply, 400, { error: result.error });
    return buildSyncResponse();
  });

  app.post('/api/sync/passphrase', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    const result = await setupPassphrase({ passphrase: body.passphrase, create: body.create });
    if ('error' in result) {
      const error: SyncApiError = { error: result.error };
      if (result.error === 's3' && result.syncError) error.syncError = result.syncError;
      if (result.error === 'not-configured') error.missing = syncReadiness();
      return fail(reply, SETUP_ERROR_STATUS[result.error], error);
    }
    void reply.code(result.status === 'created' ? 201 : 200);
    return buildSyncResponse();
  });

  app.put('/api/sync/projects', async (req, reply): Promise<SyncResponse | undefined> => {
    const body = objectBody(req.body);
    if (!body) return fail(reply, 400, { error: 'invalid-body' });
    // A project switched on now would be uploaded again right after the purge.
    if (isPurging()) return fail(reply, 409, { error: 'purge-running' });
    const result = setProjects(body.projects);
    if ('error' in result) return fail(reply, 400, { error: result.error });
    return buildSyncResponse();
  });

  app.post<{ Params: { id: string } }>(
    '/api/sync/machines/:id/forget',
    async (req, reply): Promise<SyncResponse | undefined> => {
      const result = forgetMachine(req.params.id);
      if (!result.ok) return fail(reply, result.error === 'invalid-id' ? 400 : 409, { error: result.error });
      void reply.code(202);
      return buildSyncResponse();
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/sync/machines/:id/forget',
    async (req, reply): Promise<SyncResponse | undefined> => {
      if (!isMachineId(req.params.id)) return fail(reply, 400, { error: 'invalid-id' });
      unforgetMachine(req.params.id);
      return buildSyncResponse();
    },
  );

  app.post('/api/sync/uploads/purge', async (_req, reply): Promise<SyncPurgeResponse | undefined> => {
    const blocked = notReady();
    if (blocked) return fail(reply, 409, blocked);
    const outcome = await purgeNow();
    if (outcome.ok) return { ...buildSyncResponse(), purged: outcome.result };
    if (outcome.error === 'not-configured') return fail(reply, 409, { error: 'not-configured', missing: syncReadiness() });
    if (outcome.error === 'incomplete') return fail(reply, 409, { error: 'purge-incomplete' });
    const { syncError } = outcome;
    if (syncError.code === 's3' || syncError.code === 'network') return fail(reply, 502, { error: 's3', syncError });
    return fail(reply, 500, { error: 'purge-failed' });
  });

  app.post('/api/sync/mirror/delete', async (_req, reply): Promise<SyncResponse | undefined> => {
    const result = await deleteDownloadedData();
    if (!result.ok) return fail(reply, 409, { error: result.error });
    return buildSyncResponse();
  });
}
