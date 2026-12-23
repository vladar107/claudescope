import type { FastifyInstance } from 'fastify';
import type { SystemInfoResponse } from '@claudescope/shared';
import { APP_VERSION } from '../config.js';
import { getDataVersion } from '../data/indexing/index.js';
import { detectInstallMethod, updateCommandFor } from '../install-method.js';
import { getCachedLatest, refreshLatestVersion, updateAvailable } from '../update-check.js';

const startedAt = new Date().toISOString();

function systemInfo(): SystemInfoResponse {
  const installMethod = detectInstallMethod();
  return {
    version: APP_VERSION,
    latestVersion: getCachedLatest(),
    updateAvailable: updateAvailable() !== null,
    installMethod,
    updateCommand: updateCommandFor(installMethod),
    startedAt,
    dataVersion: getDataVersion(),
  };
}

export async function registerSystemRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/system', async (): Promise<SystemInfoResponse> => systemInfo());

  app.post(
    '/api/system/update-check',
    async (_req, reply): Promise<SystemInfoResponse | undefined> => {
      if (!(await refreshLatestVersion(true))) {
        app.log.warn('on-demand update check failed');
        void reply
          .code(502)
          .send({ error: 'update check failed — could not reach the npm registry' });
        return;
      }
      return systemInfo();
    },
  );
}
