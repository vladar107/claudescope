import { useCallback, useState } from 'react';
import type { SyncStorage } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { ConfirmDialog } from '../../../components';
import { formatBytes } from '../../browse/format.js';
import { NoticeLine } from './NoticeLine.js';
import { API_ERROR_TEXT, plural } from './text.js';
import type { SyncState } from './useSync.js';

interface StorageDangerProps {
  storage: SyncStorage;
  label: string;
  projectCount: number;
  state: SyncState;
  unsaved: boolean;
  onRemoved: () => void;
}

export function StorageDanger({ storage, label, projectCount, state, unsaved, onRemoved }: StorageDangerProps) {
  const [open, setOpen] = useState<'purge' | 'mirror' | 'remove' | null>(null);
  const [deleteDownloaded, setDeleteDownloaded] = useState<boolean | null>(null);
  const close = useCallback(() => setOpen(null), []);

  const action = state.busy[storage.id];
  const busy = action !== undefined;
  const purging = action === 'purge' || storage.status.running.purge;
  const forcedDownload = storage.download && storage.envFields.includes('download');
  const projects = plural(projectCount, 'project');

  const purge = async () => {
    const result = await state.mutate(storage.id, 'purge', () => api.purgeSyncUploads(storage.id));
    if (result.ok) {
      const { objectsDeleted, bytesDeleted } = result.value.purged;
      state.notify(`${storage.id}:purge`, {
        text: `Uploads purged from ${label}: ${plural(objectsDeleted, 'object')}, ${formatBytes(bytesDeleted)}. No project uploads to it any more.`,
        error: false,
      });
    } else void state.refresh();
    close();
  };

  const deleteMirror = async () => {
    await state.mutate(
      storage.id,
      'mirror',
      () => api.deleteSyncMirror(storage.id),
      'Downloaded data deleted.',
    );
    close();
  };

  const remove = async () => {
    if (deleteDownloaded === null) return;
    const result = await state.mutate(storage.id, 'remove', () =>
      api.removeSyncStorage(storage.id, { deleteDownloaded }),
    );
    close();
    if (result.ok) onRemoved();
  };

  return (
    <div className="tv-settings__danger">
      <h4 className="tv-settings__danger-title">Danger zone</h4>
      <div className="tv-sync__danger-row">
        <p className="tv-settings__desc">
          <strong>Purge my uploads.</strong> Deletes everything this machine uploaded to this storage
          and switches off the projects that upload to it. Other storages are not affected.
        </p>
        <button
          type="button"
          className="tv-btn tv-btn--danger"
          disabled={storage.missing.length > 0 || unsaved || busy || purging}
          onClick={() => setOpen('purge')}
        >
          {purging ? 'Purging…' : 'Purge my uploads'}
        </button>
        <NoticeLine notice={state.notices[`${storage.id}:purge`]} />
      </div>
      <div className="tv-sync__danger-row">
        <p className="tv-settings__desc">
          <strong>Delete downloaded data.</strong> Removes what this machine downloaded from this
          storage and its sessions from the index. The bucket is not touched.
        </p>
        <button
          type="button"
          className="tv-btn tv-btn--danger"
          disabled={storage.download || busy}
          onClick={() => setOpen('mirror')}
        >
          Delete downloaded data
        </button>
        {storage.download ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            {forcedDownload
              ? API_ERROR_TEXT['download-forced-by-env']
              : 'Turn download off first, or the next pull brings it back.'}
          </span>
        ) : null}
        <NoticeLine notice={state.notices[`${storage.id}:mirror`]} />
      </div>
      <div className="tv-sync__danger-row">
        <p className="tv-settings__desc">
          <strong>Remove storage.</strong> Forgets the connection and its keys on this machine. Its
          projects stop uploading.
        </p>
        <button
          type="button"
          className="tv-btn tv-btn--danger"
          disabled={busy || purging}
          onClick={() => {
            setDeleteDownloaded(null);
            setOpen('remove');
          }}
        >
          Remove storage
        </button>
        <NoticeLine notice={state.notices[`${storage.id}:remove`]} />
      </div>

      {open === 'purge' ? (
        <ConfirmDialog
          title={`Purge my uploads from ${label}?`}
          confirmLabel="Purge my uploads"
          danger
          busy={action === 'purge'}
          onConfirm={() => void purge()}
          onCancel={close}
        >
          This affects {label} only: it deletes every object this machine uploaded there and switches
          off the projects that upload to it ({projects}). Your sessions on this machine stay. Other
          machines keep the copies they already downloaded until they forget this machine. Choosing
          this storage for a project again uploads it from scratch.
        </ConfirmDialog>
      ) : null}

      {open === 'mirror' ? (
        <ConfirmDialog
          title={`Delete data downloaded from ${label}?`}
          confirmLabel="Delete downloaded data"
          danger
          busy={action === 'mirror'}
          onConfirm={() => void deleteMirror()}
          onCancel={close}
        >
          This removes the transcripts of other machines that came from {label} and drops their
          sessions from the index. Their uploads stay in the bucket; turn download on to fetch them
          again.
        </ConfirmDialog>
      ) : null}

      {open === 'remove' ? (
        <ConfirmDialog
          title={`Remove ${label}?`}
          confirmLabel="Remove storage"
          danger
          busy={action === 'remove'}
          confirmDisabled={deleteDownloaded === null}
          onConfirm={() => void remove()}
          onCancel={close}
        >
          <p className="tv-sync__dialog-text">
            {projectCount > 0
              ? `${projects} will stop uploading.`
              : 'No project uploads to this storage.'}{' '}
            What this machine uploaded stays in the storage; to delete it, cancel and purge your
            uploads first.
          </p>
          <fieldset className="tv-sync__choices">
            <legend>What should happen to the data downloaded from it?</legend>
            <label className="tv-settings__toggle">
              <input
                type="radio"
                name={`tv-sync-${storage.id}-remove`}
                checked={deleteDownloaded === false}
                onChange={() => setDeleteDownloaded(false)}
              />
              <span>Keep it: the sessions of other machines stay in Claudescope</span>
            </label>
            <label className="tv-settings__toggle">
              <input
                type="radio"
                name={`tv-sync-${storage.id}-remove`}
                checked={deleteDownloaded === true}
                onChange={() => setDeleteDownloaded(true)}
              />
              <span>Delete it from this machine and from the index</span>
            </label>
          </fieldset>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
