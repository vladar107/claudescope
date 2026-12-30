import { useMemo, useState } from 'react';
import type { ProjectMeta, SyncMove, SyncResponse } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { SearchField, Spinner } from '../../../components';
import { timeAgo } from '../../browse/format.js';
import { NoticeLine } from './NoticeLine.js';
import { plural, storageLabel } from './text.js';
import type { SyncState } from './useSync.js';

type ProjectRow = { cwd: string; name: string; sessions: number; lastActive?: string };

function moveText(move: SyncMove, from: string, to: string): string {
  if (move.state === 'deleting') return `Uploaded to ${to}. Deleting from ${from}…`;
  if (move.state === 'done') {
    const text = `Moved to ${to}, removed from ${from}${move.at ? ` ${timeAgo(move.at)}` : ''}.`;
    return move.unknownFiles
      ? `${text} ${plural(move.unknownFiles, 'older upload')} of unknown project stayed in ${from}; purge it to remove them.`
      : text;
  }
  const left = move.filesLeft === undefined ? '' : `, ${plural(move.filesLeft, 'file')} left`;
  const text = `Moving to ${to}: still in ${from}${left}.`;
  if (!move.sharedFiles) return text;
  const [holds, stays] = move.sharedFiles === 1 ? ['holds', 'stays'] : ['hold', 'stay'];
  return `${text} ${plural(move.sharedFiles, 'file')} also ${holds} sessions of another project and ${stays} until that project moves too.`;
}

interface SyncProjectsProps {
  sync: SyncResponse;
  state: SyncState;
  projects: ProjectMeta[] | null;
  failed: boolean;
}

export function SyncProjects({ sync, state, projects, failed }: SyncProjectsProps) {
  const [filterText, setFilterText] = useState('');
  const [uploadedOnly, setUploadedOnly] = useState(false);
  const [pending, setPending] = useState<Record<string, string | null>>({});

  const local = useMemo(() => {
    const list: ProjectRow[] = [];
    for (const p of projects ?? []) {
      const here = p.machines.find((m) => m.machineId === sync.machineId);
      if (p.machines.length > 0 && !here?.sessionCount) continue;
      list.push({
        cwd: p.cwd,
        name: p.displayName,
        sessions: here?.sessionCount ?? p.sessionCount,
        lastActive: p.lastActive,
      });
    }
    return list;
  }, [projects, sync.machineId]);

  const { storages } = sync;
  const names = new Map([
    ...sync.kept.map((k) => [k.id, k.name] as const),
    ...storages.map((s) => [s.id, storageLabel(s, storages)] as const),
  ]);
  const nameOf = (id: string) => names.get(id) ?? 'a removed storage';
  const assigned = new Map(sync.projects.map((p) => [p.cwd, p.storage]));

  const known = new Set(local.map((p) => p.cwd));
  const elsewhere = new Set([
    ...assigned.keys(),
    ...sync.moves.map((m) => m.cwd),
    ...storages.flatMap((s) => s.status.uploaded),
  ]);
  const rows = [
    ...local,
    ...[...elsewhere]
      .filter((cwd) => !known.has(cwd))
      .map((cwd): ProjectRow => ({ cwd, name: cwd, sessions: 0 })),
  ];

  const filter = filterText.trim().toLowerCase();
  const matches = (p: ProjectRow) =>
    !filter || p.name.toLowerCase().includes(filter) || p.cwd.toLowerCase().includes(filter);
  const uploadedRows = rows
    .filter((p) => assigned.has(p.cwd) && matches(p))
    .sort((a, b) => a.name.localeCompare(b.name));
  const restRows = uploadedOnly
    ? []
    : rows
        .filter((p) => !assigned.has(p.cwd) && matches(p))
        .sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));

  const choose = async (cwd: string, storage: string | null) => {
    setPending((all) => ({ ...all, [cwd]: storage }));
    await state.mutate(`project:${cwd}`, 'storage', () => api.setSyncProject({ cwd, storage }));
    setPending(({ [cwd]: _, ...rest }) => rest);
  };

  const projectRow = (p: ProjectRow) => {
    const saving = Object.hasOwn(pending, p.cwd);
    const value = (saving ? pending[p.cwd] : assigned.get(p.cwd)) ?? '';
    const moves = sync.moves.filter((m) => m.cwd === p.cwd);
    const left = assigned.has(p.cwd) ? [] : storages.filter((s) => s.status.uploaded.includes(p.cwd));
    const notice = state.notices[`project:${p.cwd}:storage`];
    return (
      <li key={p.cwd} className="tv-sync__project">
        <div className="tv-sync__project-main">
          <span className="tv-sync__project-name" title={p.name}>
            {p.name}
          </span>
          <code className="tv-mono tv-sync__path" title={p.cwd}>
            {p.name === p.cwd ? '' : p.cwd}
          </code>
          <span className="tv-settings__hint">
            {known.has(p.cwd)
              ? plural(p.sessions, 'session') + (p.lastActive ? ` · ${timeAgo(p.lastActive)}` : '')
              : failed
                ? ''
                : 'no sessions indexed here'}
          </span>
          <select
            className="tv-select tv-sync__project-select"
            aria-label={`Storage for ${p.name}`}
            value={value}
            disabled={saving}
            onChange={(e) => void choose(p.cwd, e.target.value === '' ? null : e.target.value)}
          >
            <option value="">Don’t upload</option>
            {storages.map((s) => (
              <option key={s.id} value={s.id}>
                {nameOf(s.id)}
                {s.missing.length > 0 ? ' (not set up)' : ''}
              </option>
            ))}
          </select>
        </div>
        {moves.length > 0 || left.length > 0 || notice ? (
          <div className="tv-settings__hints">
            {moves.map((m) => (
              <span key={`${m.from}:${m.to}`} className="tv-settings__hint">
                {moveText(m, nameOf(m.from), nameOf(m.to))}
              </span>
            ))}
            {left.map((s) => (
              <span key={s.id} className="tv-settings__hint tv-settings__hint--warn">
                Still stored in {nameOf(s.id)} until you purge its uploads.
              </span>
            ))}
            <NoticeLine notice={notice} />
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <section className="tv-card tv-settings__card">
      <div className="tv-settings__card-head">
        <h2 className="tv-settings__card-title">Projects</h2>
        <span className="tv-settings__meta">
          {projects === null || failed
            ? `${assigned.size} uploaded`
            : `${assigned.size} of ${rows.length} uploaded`}{' '}
          · changes save at once
        </span>
      </div>
      <p className="tv-settings__desc">
        Nothing uploads until you choose a storage for a project. Only this machine’s sessions of a
        project are uploaded. If you choose another storage later, the uploads move there.
      </p>
      <div className="tv-sync__filters">
        <SearchField
          value={filterText}
          onChange={setFilterText}
          placeholder="Filter by name or path"
          className="tv-field--grow"
        />
        <label className="tv-settings__toggle">
          <input type="checkbox" checked={uploadedOnly} onChange={(e) => setUploadedOnly(e.target.checked)} />
          <span className="tv-settings__toggle-text">Show uploaded only</span>
        </label>
      </div>
      {failed ? (
        <span className="tv-settings__hint tv-settings__hint--error" role="alert">
          Could not load the project list. Reload the page to try again.
        </span>
      ) : null}
      {projects === null ? (
        <Spinner label="Loading projects…" />
      ) : (
        <div className="tv-sync__scroll">
          {uploadedRows.length > 0 ? (
            <>
              <div className="tv-sync__group">Uploaded · {uploadedRows.length}</div>
              <ul className="tv-sync__list">{uploadedRows.map(projectRow)}</ul>
            </>
          ) : null}
          {restRows.length > 0 ? (
            <>
              <div className="tv-sync__group">Not uploaded · {restRows.length} · most recent first</div>
              <ul className="tv-sync__list">{restRows.map(projectRow)}</ul>
            </>
          ) : null}
          {uploadedRows.length === 0 && restRows.length === 0 ? (
            <p className="tv-sync__empty">
              {rows.length === 0
                ? 'No projects with sessions from this machine yet.'
                : filter
                  ? 'No project matches the filter.'
                  : 'No project is uploaded yet.'}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
