/** Machine matching controls for a project header: unlink remote sources, or link a remote-only project to a local one. */

import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { ProjectLinkKind, ProjectLinkResponse, ProjectMeta, ProjectSource } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { useMachines } from '../../api/useMachines.js';
import { ErrorBox, MachineBadge } from '../../components';

interface Props {
  project: ProjectMeta;
  projects: ProjectMeta[];
}

const LINK_LABEL = { 'home-path': 'matched by home path', manual: 'linked by hand' } as const;

/** One link change, and the source it is for (named in the error if it fails). */
interface Step {
  source: ProjectSource;
  call: () => Promise<ProjectLinkResponse>;
}

const isLinked = (s: ProjectSource): s is ProjectSource & { link: ProjectLinkKind } => s.link !== undefined;

export function ProjectSources({ project, projects }: Props) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; err: unknown } | null>(null);
  const machines = useMachines();
  const sources = project.sources;
  if (!sources || sources.length === 0) return null;

  const remotes = sources.filter((s) => !s.isLocal);
  const hasLocal = sources.some((s) => s.isLocal);

  // Steps run in order. On a failure the rest are skipped, the failing
  // source is named, and the view still moves to where the last success left it.
  const run = async (steps: Step[]) => {
    setBusy(true);
    setError(null);
    let last: ProjectLinkResponse | null = null;
    for (const { source, call } of steps) {
      try {
        last = await call();
      } catch (err) {
        setError({ title: `Could not update the link for ${source.machineName}: ${source.cwd}`, err });
        break;
      }
    }
    setBusy(false);
    if (last) navigate(`/projects/${encodeURIComponent(last.projectId)}`);
  };

  const unlink = (s: ProjectSource) =>
    run([{ source: s, call: () => api.setProjectLink({ machineId: s.machineId, remoteCwd: s.cwd, localCwd: null }) }]);
  const reset = (s: ProjectSource) => run([{ source: s, call: () => api.clearProjectLink(s.machineId, s.cwd) }]);
  const errorBox = error ? <ErrorBox title={error.title} error={error.err} /> : null;

  if (hasLocal) {
    const linked = remotes.filter(isLinked);
    // A remote at a local project's own path groups with it whatever the
    // rules say, so only Reset (back to that project) can move it.
    const localCwds = new Set(projects.filter((p) => p.sources?.some((s) => s.isLocal)).map((p) => p.cwd));
    if (linked.length === 0) return null;
    return (
      <div className="tv-project-sources">
        {linked.map((s) => (
          <div key={`${s.machineId}:${s.cwd}`} className="tv-project-sources__row">
            <span>Also from</span>
            <MachineBadge machineId={s.machineId} machineName={s.machineName} machines={machines} />
            <span className="tv-mono">{s.cwd}</span>
            <span>· {LINK_LABEL[s.link]} ·</span>
            {localCwds.has(s.cwd) ? null : (
              <button type="button" className="tv-linkbtn" disabled={busy} onClick={() => void unlink(s)}>
                Unlink
              </button>
            )}
            {s.link === 'manual' ? (
              <button type="button" className="tv-linkbtn" disabled={busy} onClick={() => void reset(s)}>
                Reset
              </button>
            ) : null}
          </div>
        ))}
        {errorBox}
      </div>
    );
  }

  const targets = projects
    .filter((p) => p.id !== project.id && p.sources?.some((s) => s.isLocal))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const ruled = remotes.filter((s) => s.rule);

  const linkTo = (localCwd: string) =>
    run(
      remotes.map((s) => ({
        source: s,
        call: () => api.setProjectLink({ machineId: s.machineId, remoteCwd: s.cwd, localCwd }),
      })),
    );

  return (
    <div className="tv-project-sources">
      <div className="tv-project-sources__row">
        {targets.length > 0 ? (
          <select
            className="tv-select"
            aria-label="Same project as"
            value=""
            disabled={busy}
            onChange={(e) => {
              if (e.target.value) void linkTo(e.target.value);
            }}
          >
            <option value="">Same project as…</option>
            {targets.map((p) => (
              <option key={p.id} value={p.cwd} title={p.cwd}>
                {p.displayName}
              </option>
            ))}
          </select>
        ) : null}
        {ruled.length > 0 ? (
          <button
            type="button"
            className="tv-linkbtn"
            disabled={busy}
            onClick={() =>
              void run(ruled.map((s) => ({ source: s, call: () => api.clearProjectLink(s.machineId, s.cwd) })))
            }
          >
            Automatic matching
          </button>
        ) : null}
      </div>
      {errorBox}
    </div>
  );
}
