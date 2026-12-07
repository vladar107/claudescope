/**
 * Shared chrome for a single project (`/projects/:projectId` and its `/memory`
 * child). Owns the breadcrumb, project name + cwd, and the Sessions | Memory tab
 * bar with a slot beside it for the active tab's toolbar; the tab's body renders
 * through `<Outlet>`.
 *
 * Because the header and the project-meta fetch live here (not in each tab),
 * switching Sessions ↔ Memory swaps only the body — the header stays put and the
 * project list isn't refetched, so the transition reads as a panel switch rather
 * than a full page load.
 */

import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useOutletContext, useParams } from 'react-router';
import type { MachineInfo, ProjectMeta } from '@claudescope/shared';
import { api, ApiError } from '../../api/client.js';
import { useMachines } from '../../api/useMachines.js';
import { formatCost, formatCount } from '../../components';
import { useDataVersionRefetch } from '../../status/useDataVersionRefetch.js';
import { ProjectSources } from './ProjectSources.js';
import '../memory/memory.css';

export interface ProjectOutletContext {
  projectId: string;
  /** Project meta (name, cwd, per-agent breakdown); null while loading or unknown. */
  project: ProjectMeta | null;
  /** Element beside the tab bar that a tab portals its toolbar into; null until mounted. */
  toolbarSlot: HTMLElement | null;
  /** The known machines, fetched once for the whole project view. */
  machines: MachineInfo[];
}

/** Tab children read the shared project meta via this hook. */
export function useProjectContext(): ProjectOutletContext {
  return useOutletContext<ProjectOutletContext>();
}

/** Ignore aborted/offline fetch errors that are not user-actionable. */
function isBenignError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof ApiError && err.status === 0) return true;
  return false;
}

const tabClass = ({ isActive }: { isActive: boolean }): string =>
  isActive ? 'tv-memory-tabs__tab is-active' : 'tv-memory-tabs__tab';

export function ProjectLayout() {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const [project, setProject] = useState<ProjectMeta | null>(null);
  const [allProjects, setAllProjects] = useState<ProjectMeta[]>([]);
  // State, not a ref: the tab must re-render once the slot exists to portal into it.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const machines = useMachines();

  const showProjects = (projects: ProjectMeta[]): void => {
    setAllProjects(projects);
    setProject(projects.find((p) => p.id === projectId) ?? null);
  };

  // Project meta is fetched once for the whole project view; tab switches reuse it.
  useEffect(() => {
    const controller = new AbortController();
    api
      .listProjects(controller.signal)
      .then(showProjects)
      .catch((err: unknown) => {
        if (!isBenignError(err)) console.warn('Failed to load project meta', err);
      });
    return () => controller.abort();
  }, [projectId]);

  // Keep the header stats (sessions/tokens/cost) in step with the session list
  // below, which silently refetches when a reindex pass lands new data.
  useDataVersionRefetch((signal) => {
    api
      .listProjects(signal)
      .then(showProjects)
      .catch(() => {
        /* transient — the next change retries */
      });
  });

  const displayName = project?.displayName ?? projectId;

  return (
    <section>
      <div className="tv-browse__crumbs">
        <Link to="/" className="tv-linkbtn">
          ← Projects
        </Link>
        <span className="tv-muted"> / </span>
        <span className="tv-mono">{displayName}</span>
      </div>

      <header className="tv-project-header">
        <div className="tv-project-header__top">
          <h1 className="tv-page-title tv-project-header__title">{displayName}</h1>
          {project ? (
            <div className="tv-project-header__stats">
              <span>
                <strong>{formatCount(project.sessionCount)}</strong> session{project.sessionCount === 1 ? '' : 's'}
              </span>
              <span>
                <strong>{formatCount(project.totalTokens)}</strong> tokens
              </span>
              <span>
                <strong>{formatCost(project.totalCostUsd)}</strong> cost
              </span>
              <span>
                <strong>{formatCount(project.connectorIds.length)}</strong> agent
                {project.connectorIds.length === 1 ? '' : 's'}
              </span>
            </div>
          ) : null}
        </div>
        {project ? (
          <div className="tv-project-header__where">
            <span className="tv-mono">{project.cwd}</span>
            <ProjectSources project={project} projects={allProjects} machines={machines} />
          </div>
        ) : null}
      </header>

      <div className="tv-project-toolbar">
        <div className="tv-memory-tabs" role="tablist" aria-label="Project view">
          <NavLink to={`/projects/${encodeURIComponent(projectId)}`} end className={tabClass} role="tab">
            Sessions
          </NavLink>
          <NavLink
            to={`/projects/${encodeURIComponent(projectId)}/memory`}
            className={tabClass}
            role="tab"
          >
            Memory
          </NavLink>
        </div>
        <div className="tv-project-toolbar__slot" ref={setToolbarSlot} />
      </div>

      <Outlet context={{ projectId, project, toolbarSlot, machines }} />
    </section>
  );
}
