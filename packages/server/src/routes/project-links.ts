/**
 * Project-link rules: group a remote machine's project under a local one, or
 * keep it apart.
 *
 *   PUT    /api/project-links  body `ProjectLinkRequest` — save a rule.
 *   DELETE /api/project-links?machineId=&remoteCwd=      — back to automatic.
 *
 * Both regroup through the indexer (`requestRelink()`) before answering, and
 * return the id of the project the remote source sits in afterwards: a
 * project's id hashes its cwd, so it changes when the source links or unlinks.
 * The regroup is a full indexer pass, awaited like `POST /api/reindex`: a
 * request can wait through a first build or a pass already running, and it
 * runs even while the indexer is paused.
 *
 * PUT accepts only a remote project in the current snapshot. DELETE checks
 * the format alone, so a rule whose machine or project has since gone can
 * still be cleared.
 *
 * Status codes: 400 for an invalid request; 409 when `project-map.json` is
 * corrupt (it is never overwritten; the user fixes or removes it); 500 when
 * the rule was saved but the regroup pass failed (the next pass applies it).
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProjectLinkRequest, ProjectLinkResponse } from '@claudescope/shared';
import { PROJECT_MAP_PATH } from '../config.js';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { getKnownMachines, requestRelink } from '../data/index.js';
import { projectIdFromCwd } from '../data/project-id.js';
import {
  MAX_PROJECT_LINK_PATH,
  ProjectLinkRuleError,
  ProjectMapCorruptError,
  deleteProjectLinkRule,
  getProjectLinks,
  setProjectLinkRule,
  validLinkPath,
  type ProjectLink,
} from '../data/project-links.js';
import { isMachineId, localMachine } from '../machine.js';
import { BadRequestError } from '../params.js';
import { contractHome } from '../util/paths.js';

/** A non-empty path of at most {@link MAX_PROJECT_LINK_PATH} characters, or a 400. */
function pathField(v: unknown, field: string): string {
  if (!validLinkPath(v)) throw new BadRequestError(`${field} must be a path of 1 to ${MAX_PROJECT_LINK_PATH} characters`);
  return v;
}

/** A remote machine's id: a canonical machine id that is not this machine's, or a 400. */
function remoteMachineId(v: unknown): string {
  if (!isMachineId(v)) throw new BadRequestError('machineId must be a machine id');
  if (v === localMachine().id) throw new BadRequestError('machineId must be another machine, not this one');
  return v;
}

/** The snapshot entry of a remote project, after checking the machine is a known remote one. */
function remoteProject(machineIdRaw: unknown, remoteCwdRaw: unknown): ProjectLink {
  const machineId = remoteMachineId(machineIdRaw);
  const remoteCwd = pathField(remoteCwdRaw, 'remoteCwd');
  if (!getKnownMachines().has(machineId)) throw new BadRequestError('machineId is not a known machine');
  const link = getProjectLinks().find((l) => l.machineId === machineId && l.remoteCwd === remoteCwd);
  if (link === undefined) throw new BadRequestError('remoteCwd is not a project of that machine');
  return link;
}

/** Whether this machine has sessions in the project at `cwd`. */
async function isLocalProject(cwd: string): Promise<boolean> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT 1 FROM sessions
     WHERE machine_id = ${sqlString(localMachine().id)} AND project_cwd = ${sqlString(cwd)}
     LIMIT 1`,
  );
  return rows.length > 0;
}

/** The id of the project a remote source sits in, as the last rebuild resolved it. */
function resultingProjectId(machineId: string, remoteCwd: string, fallbackCwd: string): ProjectLinkResponse {
  const link = getProjectLinks().find((l) => l.machineId === machineId && l.remoteCwd === remoteCwd);
  return { projectId: projectIdFromCwd(link ? (link.localCwd ?? link.remoteCwd) : fallbackCwd) };
}

/**
 * Run a rule change: a corrupt map is a 409 (never overwritten), an invalid
 * rule a 400. Returns false once a reply was sent.
 */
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

/** Regroup; a failed pass is a 500 that says the rule is saved. Returns false once a reply was sent. */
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
    // Sessions group by cwd, so a remote project at a local project's path is
    // in it with no link: keeping it apart, or linking it onto itself, changes nothing.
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
