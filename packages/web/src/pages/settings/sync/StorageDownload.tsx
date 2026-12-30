import type { SyncStorage } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { NoticeLine } from './NoticeLine.js';
import type { SyncState } from './useSync.js';

interface StorageDownloadProps {
  storage: SyncStorage;
  state: SyncState;
  machineName: (id: string) => string;
}

export function StorageDownload({ storage, state, machineName }: StorageDownloadProps) {
  const busy = state.busy[storage.id] !== undefined;
  const fromEnv = storage.envFields.includes('download');
  const id = `tv-sync-${storage.id}-download`;
  const forgottenIds = new Set(storage.forgotten.map((f) => f.id));
  const pulled = (storage.status.lastPull?.machines ?? []).filter((m) => !forgottenIds.has(m.machineId));

  return (
    <div className="tv-sync__stack">
      <div className="tv-settings__row">
        <div className="tv-settings__row-head">
          <label className="tv-settings__label" htmlFor={id}>
            Download other machines
          </label>
          {fromEnv ? (
            <>
              <span className="tv-settings__badge tv-settings__badge--env">env</span>
              <code className="tv-settings__envvar tv-mono">$CLAUDESCOPE_SYNC_DOWNLOAD</code>
            </>
          ) : null}
        </div>
        <label className={fromEnv ? 'tv-settings__toggle is-disabled' : 'tv-settings__toggle'}>
          <input
            id={id}
            type="checkbox"
            className="tv-switch__input"
            checked={storage.download}
            disabled={fromEnv || busy}
            onChange={(e) => {
              const download = e.target.checked;
              void state.mutate(storage.id, 'download', () => api.updateSyncStorage(storage.id, { download }));
            }}
          />
          <span className="tv-switch" aria-hidden="true" />
          <span className="tv-settings__toggle-text">{storage.download ? 'On' : 'Off'}</span>
        </label>
        <div className="tv-settings__hints">
          <NoticeLine notice={state.notices[`${storage.id}:download`]} />
          {fromEnv ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Set by $CLAUDESCOPE_SYNC_DOWNLOAD in this process
            </span>
          ) : (
            <span className="tv-settings__hint">Saved at once.</span>
          )}
        </div>
      </div>
      <div className="tv-sync__warning" role="note">
        Downloaded transcripts are decrypted here: they sit in plaintext in the mirror under the state
        dir, the normalize cache and the index, like local sessions.
      </div>
      <span className="tv-settings__label">Machines</span>
      <NoticeLine notice={state.notices[`${storage.id}:machines`]} />
      {pulled.length === 0 && storage.forgotten.length === 0 ? (
        <span className="tv-settings__hint">No other machine pulled yet.</span>
      ) : (
        <ul className="tv-sync__machines">
          {pulled.map((m) => {
            const name = machineName(m.machineId);
            return (
              <li key={m.machineId}>
                <span className="tv-sync__machine-name">{name}</span>
                <span
                  className={
                    m.status === 'updated'
                      ? 'tv-settings__hint tv-sync__ok'
                      : m.status === 'skipped'
                        ? 'tv-settings__hint tv-settings__hint--warn'
                        : 'tv-settings__hint'
                  }
                >
                  {m.status}
                  {m.reason ? ` (${m.reason})` : ''}
                </span>
                <button
                  type="button"
                  className="tv-btn tv-btn--secondary tv-sync__row-action"
                  aria-label={`Forget ${name}`}
                  disabled={busy}
                  onClick={() =>
                    void state.mutate(
                      storage.id,
                      'machines',
                      () => api.forgetSyncMachine(storage.id, m.machineId),
                      `${name} forgotten: its data downloaded from this storage is being removed.`,
                    )
                  }
                >
                  Forget
                </button>
              </li>
            );
          })}
          {storage.forgotten.map((f) => {
            const name = f.name ?? machineName(f.id);
            return (
              <li key={f.id} className="is-forgotten">
                <span className="tv-sync__machine-name">{name}</span>
                <span className="tv-settings__hint">forgotten</span>
                <button
                  type="button"
                  className="tv-btn tv-btn--secondary tv-sync__row-action"
                  aria-label={`Pull ${name} again`}
                  disabled={busy}
                  onClick={() =>
                    void state.mutate(
                      storage.id,
                      'machines',
                      () => api.unforgetSyncMachine(storage.id, f.id),
                      `${name} is pulled again from the next pull.`,
                    )
                  }
                >
                  Undo
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
