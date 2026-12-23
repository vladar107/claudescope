import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProjectLinkRequest, ProjectLinkResponse } from '@claudescope/shared';
import { PROJECT_MAP_PATH } from '../config.js';
import { requestRelink } from '../data/indexing/index.js';
import { getKnownMachines } from '../data/projects/machines.js';
import { projectIdFromCwd } from '../data/projects/id.js';
import {
  MAX_PROJECT_LINK_PATH,
  ProjectLinkRuleError,
  ProjectMapCorruptError,
  deleteProjectLinkRule,
  getProjectLinks,
  setProjectLinkRule,
  validLinkPath,
  type ProjectLink,
} from '../data/projects/links.js';
import { isLocalProject } from '../data/projects/list.js';
import { isMachineId, localMachine } from '../machine.js';
import { BadRequestError } from '../params.js';
import { contractHome } from '../util/paths.js';

function pathField(v: unknown, field: string): string {
  if (!validLinkPath(v)) throw new BadRequestError(`${field} must be a path of 1 to ${MAX_PROJECT_LINK_PATH} characters`);
  return v;
}

function remoteMachineId(v: unknown): string {
  if (!isMachineId(v)) throw new BadRequestError('machineId must be a machine id');
  if (v === localMachine().id) throw new BadRequestError('machineId must be another machine, not this one');
  return v;
}

function remoteProject(machineIdRaw: unknown, remoteCwdRaw: unknown): ProjectLink {
  const machineId = remoteMachineId(machineIdRaw);
  const remoteCwd = pathField(remoteCwdRaw, 'remoteCwd');
  if (!getKnownMachines().has(machineId)) throw new BadRequestError('machineId is not a known machine');
  const link = getProjectLinks().find((l) => l.machineId === machineId && l.remoteCwd === remoteCwd);
  if (link === undefined) throw new BadRequestError('remoteCwd is not a project of that machine');
  return link;
}

function resultingProjectId(machineId: string, remoteCwd: string, fallbackCwd: string): ProjectLinkResponse {
  const link = getProjectLinks().find((l) => l.machineId === machineId && l.remoteCwd === remoteCwd);
  return { projectId: projectIdFromCwd(link ? (link.localCwd ?? link.remoteCwd) : fallbackCwd) };
}

function changeRule(reply: FastifyReply, change: () => void): boolean {
  try {
    change();
    return true;
  } catch (err) {
    if (err instanceof ProjectMapCorruptError) {
      void reply.code(409).send({
        error: `${contractHome(PROJECT_MAP_PATH)} is not a valid project map; fix or remove it before changing project links`,
      });
      return false;
    }
    if (err instanceof ProjectLinkRuleError) throw new BadRequestError(err.message);
    throw err;
  }
}

async function relink(app: FastifyInstance, reply: FastifyReply): Promise<boolean> {
  try {
    await requestRelink();
    return true;
  } catch (err) {
    app.log.error({ err }, 'project relink failed');
    void reply.code(500).send({
      error: 'The project link is saved, but regrouping failed; the next index pass applies it',
    });
    return false;
  }
}

export async function registerProjectLinksRoutes(app: FastifyInstance): Promise<void> {
  app.put('/api/project-links', async (req, reply): Promise<ProjectLinkResponse | undefined> => {
    const body = req.body as Partial<Record<keyof ProjectLinkRequest, unknown>> | undefined;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestError('body must be { machineId, remoteCwd, localCwd: string | null }');
    }
    const { machineId, remoteCwd } = remoteProject(body.machineId, body.remoteCwd);
    const localCwd = body.localCwd === null ? null : pathField(body.localCwd, 'localCwd (or null)');

    if (localCwd !== null && !(await isLocalProject(localCwd))) {
      throw new BadRequestError('localCwd is not a project on this machine');
    }
    if ((localCwd === null || localCwd === remoteCwd) && (await isLocalProject(remoteCwd))) {
      throw new BadRequestError('a remote project at the same path as a local project always groups with it');
    }

    if (!changeRule(reply, () => setProjectLinkRule(machineId, remoteCwd, localCwd))) return;
    if (!(await relink(app, reply))) return;
    return resultingProjectId(machineId, remoteCwd, localCwd ?? remoteCwd);
  });

  app.delete('/api/project-links', async (req, reply): Promise<ProjectLinkResponse | undefined> => {
    const query = req.query as Record<string, unknown>;
    const machineId = remoteMachineId(query.machineId);
    const remoteCwd = pathField(query.remoteCwd, 'remoteCwd');
    let removed = false;
    if (!changeRule(reply, () => (removed = deleteProjectLinkRule(machineId, remoteCwd)))) return;
    if (removed && !(await relink(app, reply))) return;
    return resultingProjectId(machineId, remoteCwd, remoteCwd);
  });
}
