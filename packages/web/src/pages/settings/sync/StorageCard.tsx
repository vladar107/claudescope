import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Download, Upload } from 'lucide-react';
import type { SyncStorage } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { formatBytes, timeAgo } from '../../browse/format.js';
import { NoticeLine } from './NoticeLine.js';
import { StorageDanger } from './StorageDanger.js';
import { StorageDownload } from './StorageDownload.js';
import { StorageFields, type ConnectionField, type ConnectionValues } from './StorageFields.js';
import { StoragePassphrase, StorageSecret } from './StorageKeys.js';
import { missingText, plural, syncErrorText, type FieldErrors } from './text.js';
import { canRun, type SyncState } from './useSync.js';

export type ChipState = { cls: string; label: string };

export function storageChip(storage: SyncStorage, action?: string): ChipState {
  const { running, lastPushError, lastPullError } = storage.status;
  if (action === 'purge' || running.purge) return { cls: 'indexing', label: 'PURGING' };
  if (running.push) return { cls: 'indexing', label: 'PUSHING' };
  if (running.pull) return { cls: 'indexing', label: 'PULLING' };
  if (storage.missing.length > 0) return { cls: 'paused', label: 'NOT CONFIGURED' };
  if (lastPushError || lastPullError) return { cls: 'failed', label: 'LAST RUN FAILED' };
  return { cls: 'watching', label: 'READY' };
}

export function Chip({ chip }: { chip: ChipState }) {
  return (
    <span className={`tv-settings__chip tv-settings__chip--${chip.cls}`}>
      <span className="tv-settings__chip-dot" aria-hidden="true" />
      {chip.label}
    </span>
  );
}

interface StorageCardProps {
  storage: SyncStorage;
  label: string;
  projectCount: number;
  state: SyncState;
  machineName: (id: string) => string;
  focusOnMount: boolean;
  onRemoved: () => void;
}

export function StorageCard({
  storage,
  label,
  projectCount,
  state,
  machineName,
  focusOnMount,
  onRemoved,
}: StorageCardProps) {
  const { id, status } = storage;
  const ready = storage.missing.length === 0;
  const [open, setOpen] = useState(!ready);
  const [draft, setDraft] = useState<Partial<ConnectionValues>>({});
  const [errors, setErrors] = useState<FieldErrors>({});
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusOnMount) toggleRef.current?.focus();
  }, [focusOnMount]);

  const action = state.busy[id];
  const busy = action !== undefined;
  const values: ConnectionValues = {
    name: draft.name ?? storage.name,
    endpoint: draft.endpoint ?? storage.endpoint,
    bucket: draft.bucket ?? storage.bucket,
    region: draft.region ?? storage.region,
    accessKeyId: draft.accessKeyId ?? storage.accessKeyId,
    caFile: draft.caFile ?? storage.caFile,
  };
  const dirty = new Set(
    (Object.keys(draft) as ConnectionField[]).filter(
      (f) => values[f] !== storage[f] && !storage.envFields.includes(f),
    ),
  );
  const unsaved = dirty.size > 0;

  const save = async () => {
    const req = Object.fromEntries([...dirty].map((f) => [f, values[f].trim()]));
    setErrors({});
    const result = await state.mutate(
      id,
      'connection',
      () => api.updateSyncStorage(id, req),
      'Connection saved.',
    );
    if (result.ok) setDraft({});
    else setErrors(result.failure.fields ?? {});
  };

  const discard = () => {
    setDraft({});
    setErrors({});
    state.notify(`${id}:connection`, null);
  };

  const { lastPush, lastPull, lastPushError, lastPullError } = status;
  const bodyId = `tv-sync-${id}-body`;

  return (
    <section className="tv-card tv-settings__card" aria-labelledby={`tv-sync-${id}-title`}>
      <div className="tv-sync__storage-head">
        <div className="tv-sync__storage-id">
          <h3 id={`tv-sync-${id}-title`} className="tv-settings__card-title">
            {storage.name}
          </h3>
          <span className="tv-mono tv-sync__address">
            {storage.endpoint || 'no endpoint'} · {storage.bucket || 'no bucket'}
          </span>
        </div>
        <Chip chip={storageChip(storage, action)} />
      </div>

      <div className="tv-sync__stats">
        <div className="tv-sync__stat">
          <span className="tv-settings__label">Last push</span>
          <span className="tv-sync__stat-value">{lastPush ? timeAgo(lastPush.at) : 'never'}</span>
          {lastPush ? (
            <span className="tv-settings__hint">
              {lastPush.outcome} · {plural(lastPush.filesUploaded, 'file')} ·{' '}
              {formatBytes(lastPush.bytesUploaded)}
              {lastPush.skippedFiles > 0 ? ` · ${lastPush.skippedFiles} skipped` : ''}
            </span>
          ) : null}
        </div>
        <div className="tv-sync__stat">
          <span className="tv-settings__label">Last pull</span>
          <span className="tv-sync__stat-value">{lastPull ? timeAgo(lastPull.at) : 'never'}</span>
          {lastPull ? (
            <span className="tv-settings__hint">
              {plural(lastPull.machines.length, 'machine')} · {plural(lastPull.filesWritten, 'file')} ·{' '}
              {formatBytes(lastPull.bytesDownloaded)}
            </span>
          ) : null}
        </div>
        <div className="tv-sync__stat">
          <span className="tv-settings__label">Used space</span>
          <span className="tv-sync__stat-value">≈ {formatBytes(status.bucketBytes)}</span>
          <span className="tv-settings__hint">this machine + last pulled, before compression</span>
        </div>
      </div>

      <div className="tv-settings__hints">
        {lastPushError ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            Last push error {timeAgo(lastPushError.at)}: {syncErrorText(lastPushError)}
          </span>
        ) : null}
        {lastPullError ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            Last pull error {timeAgo(lastPullError.at)}: {syncErrorText(lastPullError)}
          </span>
        ) : null}
        {!ready ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            Needs {missingText(storage.missing)}.
          </span>
        ) : unsaved ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            Save the connection first: it has unsaved edits.
          </span>
        ) : !storage.download ? (
          <span className="tv-settings__hint">Pull needs download on.</span>
        ) : null}
        <NoticeLine notice={state.notices[`${id}:push`]} />
        <NoticeLine notice={state.notices[`${id}:pull`]} />
      </div>

      <div className="tv-sync__storage-actions">
        <button
          ref={toggleRef}
          type="button"
          className="tv-btn tv-btn--secondary"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={`Settings of ${label}`}
          onClick={() => setOpen(!open)}
        >
          <ChevronRight size={14} aria-hidden="true" className={open ? 'tv-sync__chevron is-open' : 'tv-sync__chevron'} />
          Settings
        </button>
        <button
          type="button"
          className="tv-btn tv-btn--secondary"
          aria-label={`Push now to ${label}`}
          disabled={!canRun(storage, 'push') || unsaved || busy || status.running.push}
          onClick={() => void state.startRun(id, 'push')}
        >
          <Upload size={14} aria-hidden="true" />
          {status.running.push ? 'Pushing…' : 'Push now'}
        </button>
        <button
          type="button"
          className="tv-btn tv-btn--secondary"
          aria-label={`Pull now from ${label}`}
          disabled={!canRun(storage, 'pull') || unsaved || busy || status.running.pull}
          onClick={() => void state.startRun(id, 'pull')}
        >
          <Download size={14} aria-hidden="true" />
          {status.running.pull ? 'Pulling…' : 'Pull now'}
        </button>
      </div>

      <div id={bodyId} className="tv-sync__storage-body" hidden={!open}>
        <form
          className="tv-sync__stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (unsaved && !busy) void save();
          }}
        >
          <h4 className="tv-sync__subtitle">Connection</h4>
          <StorageFields
            idPrefix={`tv-sync-${id}`}
            values={values}
            dirty={dirty}
            envFields={storage.envFields}
            errors={errors}
            onChange={(field, value) => {
              setDraft((d) => ({ ...d, [field]: value }));
              setErrors((all) => ({ ...all, [field]: undefined }));
            }}
          />
          <div className="tv-sync__inline">
            <button type="submit" className="tv-btn tv-btn--primary" disabled={!unsaved || busy}>
              {action === 'connection' ? 'Saving…' : 'Save connection'}
            </button>
            {unsaved ? (
              <button type="button" className="tv-btn tv-btn--secondary" disabled={busy} onClick={discard}>
                Discard
              </button>
            ) : null}
          </div>
          <NoticeLine notice={state.notices[`${id}:connection`]} />
        </form>
        <StorageSecret storage={storage} state={state} />
        <div className="tv-settings__grid2 tv-sync__divided">
          <StoragePassphrase storage={storage} state={state} unsaved={unsaved} />
          <StorageDownload storage={storage} state={state} machineName={machineName} />
        </div>
        <StorageDanger
          storage={storage}
          label={label}
          projectCount={projectCount}
          state={state}
          unsaved={unsaved}
          onRemoved={onRemoved}
        />
      </div>
    </section>
  );
}
