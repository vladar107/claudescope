import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, Plus, Upload } from 'lucide-react';
import type {
  EditableSetting,
  MachineInfo,
  ProjectMeta,
  SettingValue,
  SyncResponse,
  SyncStorage,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { ConfirmDialog, ErrorBox, Spinner } from '../../components';
import { SettingRow } from './SettingRow.js';
import { AddStorage } from './sync/AddStorage.js';
import { NoticeLine } from './sync/NoticeLine.js';
import { Chip, StorageCard, type ChipState } from './sync/StorageCard.js';
import { SyncProjects } from './sync/SyncProjects.js';
import { storageLabel } from './sync/text.js';
import { ALL_STORAGES, canRun, useSync } from './sync/useSync.js';

const STORAGES_SECTION = 'storages';

function overallChip({ storages }: SyncResponse): ChipState {
  const running = (kind: 'push' | 'pull' | 'purge') => storages.some((s) => s.status.running[kind]);
  if (running('purge')) return { cls: 'indexing', label: 'PURGING' };
  if (running('push')) return { cls: 'indexing', label: 'PUSHING' };
  if (running('pull')) return { cls: 'indexing', label: 'PULLING' };
  const ready = storages.filter((s) => s.missing.length === 0);
  if (ready.length === 0) return { cls: 'paused', label: 'NOT CONFIGURED' };
  const failed = ready.filter((s) => s.status.lastPushError || s.status.lastPullError);
  if (failed.length > 0) return { cls: 'failed', label: `${failed.length} OF ${storages.length} FAILED` };
  return ready.length === storages.length
    ? { cls: 'watching', label: 'READY' }
    : { cls: 'paused', label: `${ready.length} OF ${storages.length} READY` };
}

export interface SyncTabProps {
  rows: EditableSetting[];
  draft: Record<string, SettingValue>;
  fieldErrors: Record<string, string>;
  dirtyKeys: ReadonlySet<string>;
  onChange: (key: string, value: SettingValue) => void;
  baselineOf: (s: EditableSetting) => SettingValue;
  settingsRevision: number;
}

export function SyncTab({
  rows,
  draft,
  fieldErrors,
  dirtyKeys,
  onChange,
  baselineOf,
  settingsRevision,
}: SyncTabProps) {
  const state = useSync(settingsRevision);
  const { sync, loadError, busy, notices } = state;
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [keptToDelete, setKeptToDelete] = useState<{ id: string; name: string } | null>(null);
  const closeKept = useCallback(() => setKeptToDelete(null), []);

  useEffect(() => {
    const controller = new AbortController();
    api
      .listMachines(controller.signal)
      .then(setMachines)
      .catch(() => {});
    api
      .listProjects(controller.signal)
      .then(setProjects)
      .catch(() => {
        if (controller.signal.aborted) return;
        setProjects([]);
        setProjectsFailed(true);
      });
    return () => controller.abort();
  }, []);

  const machineName = useMemo(() => {
    const names = new Map(machines.map((m) => [m.id, m.name]));
    return (id: string) => names.get(id) ?? id.slice(0, 8);
  }, [machines]);

  const renderRow = (key: string) => {
    const s = rows.find((r) => r.key === key);
    if (!s) return null;
    return (
      <SettingRow
        key={s.key}
        setting={s}
        value={draft[s.key] ?? baselineOf(s)}
        error={fieldErrors[s.key]}
        dirty={dirtyKeys.has(s.key)}
        onChange={(v) => onChange(s.key, v)}
      />
    );
  };

  if (!sync) {
    return (
      <div id="panel-sync" role="tabpanel" aria-labelledby="tab-sync" className="tv-settings__panel tv-sync">
        {loadError ? (
          <ErrorBox title="Failed to load sync status" error={loadError} onRetry={() => void state.refresh()} />
        ) : (
          <Spinner label="Loading sync…" />
        )}
      </div>
    );
  }

  const { storages, kept } = sync;
  const starting = busy[ALL_STORAGES];
  const pushing = storages.some((s) => s.status.running.push);
  const pulling = storages.some((s) => s.status.running.pull);
  const canPush = storages.some((s) => canRun(s, 'push'));
  const canPull = storages.some((s) => canRun(s, 'pull'));

  const deleteKept = async (id: string) => {
    await state.mutate(`kept:${id}`, 'delete', () => api.deleteSyncMirror(id));
    closeKept();
  };

  // A storage that is added later can get the same id.
  const onRemoved = ({ id, name }: SyncStorage) => {
    for (const section of Object.keys(notices)) {
      if (section.startsWith(`${id}:`)) state.notify(section, null);
    }
    state.notify(STORAGES_SECTION, { text: `${name} removed.`, error: false });
  };

  return (
    <div id="panel-sync" role="tabpanel" aria-labelledby="tab-sync" className="tv-settings__panel tv-sync">
      <section className="tv-settings__section">
        <div className="tv-settings__section-head">
          <div>
            <h2 className="tv-settings__section-title">Cross-machine Sync</h2>
            <p className="tv-settings__desc">
              Uploads each project you choose to one storage, encrypted with that storage’s
              passphrase. With download on, other machines’ uploads appear here as their own sessions.
            </p>
          </div>
          <Chip chip={overallChip(sync)} />
        </div>

        <div className="tv-sync__run-tiles">
          <button
            type="button"
            className={starting === 'push' || pushing ? 'tv-settings__tile is-busy' : 'tv-settings__tile'}
            disabled={!canPush || starting !== undefined || pushing}
            onClick={() => void state.startRun(ALL_STORAGES, 'push')}
          >
            <Upload size={20} aria-hidden="true" />
            <span>{pushing ? 'Pushing…' : 'Push now'}</span>
          </button>
          <button
            type="button"
            className={starting === 'pull' || pulling ? 'tv-settings__tile is-busy' : 'tv-settings__tile'}
            disabled={!canPull || starting !== undefined || pulling}
            onClick={() => void state.startRun(ALL_STORAGES, 'pull')}
          >
            <Download size={20} aria-hidden="true" />
            <span>{pulling ? 'Pulling…' : 'Pull now'}</span>
          </button>
        </div>
        <div className="tv-settings__hints">
          {loadError ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Status may be out of date: {loadError}
            </span>
          ) : null}
          {canPush ? (
            <span className="tv-settings__hint">
              {canPull
                ? 'Both run for every storage that is ready.'
                : 'Runs for every storage that is ready. Pull needs a storage with download on.'}
            </span>
          ) : null}
          {canPush && sync.projects.length === 0 ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              No project uploads yet: choose a storage for each one under Projects.
            </span>
          ) : null}
          <NoticeLine notice={notices[`${ALL_STORAGES}:push`]} />
          <NoticeLine notice={notices[`${ALL_STORAGES}:pull`]} />
        </div>
      </section>

      <section className="tv-settings__section">
        <div className="tv-settings__section-head">
          <h2 className="tv-settings__section-title">Storages</h2>
          {storages.length > 0 && !adding ? (
            <button type="button" className="tv-btn tv-btn--secondary" onClick={() => setAdding(true)}>
              <Plus size={14} aria-hidden="true" />
              Add storage
            </button>
          ) : null}
        </div>
        <NoticeLine notice={notices[STORAGES_SECTION]} />
        {adding || storages.length === 0 ? (
          <AddStorage
            state={state}
            onCreated={(id) => {
              setAdding(false);
              setCreatedId(id);
              state.notify(STORAGES_SECTION, null);
            }}
            onCancel={storages.length > 0 ? () => setAdding(false) : undefined}
          />
        ) : null}
        {storages.map((s) => (
          <StorageCard
            key={s.id}
            storage={s}
            label={storageLabel(s, storages)}
            projectCount={sync.projects.filter((p) => p.storage === s.id).length}
            state={state}
            machineName={machineName}
            focusOnMount={s.id === createdId}
            onRemoved={() => onRemoved(s)}
          />
        ))}
        {kept.length > 0 ? (
          <ul className="tv-card tv-sync__machines">
            {kept.map((k) => (
              <li key={k.id} className="tv-sync__kept">
                <span className="tv-sync__machine-name">Downloads kept from {k.name}</span>
                <button
                  type="button"
                  className="tv-btn tv-btn--danger tv-sync__row-action"
                  aria-label={`Delete downloads kept from ${k.name}`}
                  disabled={busy[`kept:${k.id}`] !== undefined}
                  onClick={() => setKeptToDelete(k)}
                >
                  Delete
                </button>
                <NoticeLine notice={notices[`kept:${k.id}:delete`]} />
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <SyncProjects sync={sync} state={state} projects={projects} failed={projectsFailed} />

      <div className="tv-settings__grid2">
        <section className="tv-card tv-settings__card">
          <h2 className="tv-settings__card-title">This Machine</h2>
          <div>
            {renderRow('machineName')}
            <span className="tv-settings__hint">
              Other machines show this machine’s sessions under this name. ID{' '}
              <code className="tv-mono">{sync.machineId}</code>
            </span>
            {renderRow('syncCompress')}
            <span className="tv-settings__hint">
              Applies to new uploads only. Claudescope 0.35.0 and older can’t download from a machine
              that has uploaded compressed data.
            </span>
          </div>
        </section>

        <section className="tv-card tv-settings__card">
          <h2 className="tv-settings__card-title">Schedule</h2>
          <div>
            {renderRow('syncPushIntervalMs')}
            {renderRow('syncPullIntervalMs')}
          </div>
          <span className="tv-settings__hint">
            For all storages. 0 turns a timer off; otherwise at least 60000. Each push writes to the
            bucket, so short intervals spend the provider’s write quota.
          </span>
        </section>
      </div>

      {keptToDelete ? (
        <ConfirmDialog
          title={`Delete downloads kept from ${keptToDelete.name}?`}
          confirmLabel="Delete downloads"
          danger
          busy={busy[`kept:${keptToDelete.id}`] !== undefined}
          onConfirm={() => void deleteKept(keptToDelete.id)}
          onCancel={closeKept}
        >
          This removes the transcripts that were downloaded from this storage before you removed it,
          and drops their sessions from the index. The bucket is not touched.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
