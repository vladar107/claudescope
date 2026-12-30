import { useState } from 'react';
import type { SyncStorage } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { NoticeLine } from './NoticeLine.js';
import { API_ERROR_TEXT } from './text.js';
import type { SyncState } from './useSync.js';

const MIN_NEW_PASSPHRASE_CHARS = 12;

interface StorageKeysProps {
  storage: SyncStorage;
  state: SyncState;
  unsaved: boolean;
}

export function StorageSecret({ storage, state }: Omit<StorageKeysProps, 'unsaved'>) {
  const [secret, setSecret] = useState('');
  const busy = state.busy[storage.id] !== undefined;
  const id = `tv-sync-${storage.id}-secret`;

  const save = async (value: string | null) => {
    const result = await state.mutate(
      storage.id,
      'secret',
      () => api.setSyncCredentials(storage.id, { secretAccessKey: value }),
      value === null ? 'Secret cleared.' : 'Secret saved.',
    );
    if (result.ok) setSecret('');
  };

  return (
    <div className="tv-settings__row tv-sync__divided">
      <div className="tv-settings__row-head">
        <label className="tv-settings__label" htmlFor={id}>
          Secret access key
        </label>
        <span
          className={
            storage.secretSet
              ? 'tv-settings__badge tv-settings__badge--ok'
              : 'tv-settings__badge tv-settings__badge--default'
          }
        >
          {storage.secretSet ? 'set' : 'not set'}
        </span>
        {storage.secretFromEnv ? (
          <>
            <span className="tv-settings__badge tv-settings__badge--env">env</span>
            <code className="tv-settings__envvar tv-mono">$CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY</code>
          </>
        ) : null}
      </div>
      <div className="tv-sync__inline">
        <input
          id={id}
          type="password"
          autoComplete="new-password"
          className="tv-settings__input tv-mono"
          placeholder={storage.secretSet && !storage.secretFromEnv ? 'Enter a new secret to replace it' : ''}
          value={secret}
          disabled={storage.secretFromEnv}
          onChange={(e) => setSecret(e.target.value)}
        />
        <button
          type="button"
          className="tv-btn tv-btn--secondary"
          disabled={secret.trim() === '' || busy || storage.secretFromEnv}
          onClick={() => void save(secret.trim())}
        >
          Save
        </button>
        {storage.secretSet && !storage.secretFromEnv ? (
          <button
            type="button"
            className="tv-btn tv-btn--secondary"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Clear
          </button>
        ) : null}
      </div>
      <div className="tv-settings__hints">
        <NoticeLine notice={state.notices[`${storage.id}:secret`]} />
        {storage.secretFromEnv ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            Set by $CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY in this process
          </span>
        ) : (
          <span className="tv-settings__hint">
            Saved at once, owner-only in the state dir; never sent back to the browser.
          </span>
        )}
      </div>
    </div>
  );
}

export function StoragePassphrase({ storage, state, unsaved }: StorageKeysProps) {
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [createStep, setCreateStep] = useState(false);
  const busy = state.busy[storage.id] !== undefined;
  const running = state.busy[storage.id] === 'passphrase';
  const section = `${storage.id}:passphrase`;
  const id = `tv-sync-${storage.id}-passphrase`;
  const connectionMissing = storage.missing.some((m) => m !== 'passphrase');

  const clear = () => {
    setPassphrase('');
    setConfirmPassphrase('');
    setCreateStep(false);
  };

  const unlock = async (create: boolean) => {
    const result = await state.mutate(
      storage.id,
      'passphrase',
      () => api.setupSyncPassphrase(storage.id, create ? { passphrase, create: true } : { passphrase }),
      create
        ? 'Bucket initialised. Keys saved for this bucket.'
        : 'Bucket unlocked. Keys saved for this bucket.',
    );
    if (result.ok) clear();
    else if (!create && result.failure.code === 'not-initialized') {
      if (passphrase.trim() === '' || [...passphrase].length < MIN_NEW_PASSPHRASE_CHARS) {
        state.notify(section, {
          text: `${API_ERROR_TEXT['not-initialized']} ${API_ERROR_TEXT['invalid-passphrase']}`,
          error: true,
        });
      } else {
        state.notify(section, null);
        setCreateStep(true);
      }
    }
  };

  return (
    <div className="tv-sync__stack">
      <div className="tv-settings__card-head">
        <h4 className="tv-sync__subtitle">Encryption passphrase</h4>
        <span
          className={
            storage.keysSet
              ? 'tv-settings__badge tv-settings__badge--ok'
              : 'tv-settings__badge tv-settings__badge--default'
          }
        >
          {storage.keysSet ? 'unlocked' : 'locked'}
        </span>
      </div>
      <p className="tv-settings__desc">
        Every machine on this bucket uses the same passphrase. Only keys derived from it are stored
        here; the passphrase itself is never saved.
      </p>
      <div className="tv-sync__warning" role="note">
        <strong>No recovery.</strong> Lose the passphrase and nothing in the bucket can be decrypted,
        by you or anyone else. Keep it in a password manager.
      </div>
      <div className="tv-settings__row">
        <label className="tv-settings__label" htmlFor={id}>
          {storage.keysSet ? 'Enter again (new bucket or reset)' : 'Passphrase'}
        </label>
        {createStep ? (
          <>
            <input
              id={id}
              type="password"
              autoComplete="new-password"
              className="tv-settings__input tv-mono"
              value={passphrase}
              disabled
            />
            <p className="tv-settings__desc">
              This bucket has no sync data yet. Initialising it sets this passphrase for every machine
              that syncs through it. Type it again to confirm.
            </p>
            <label className="tv-settings__label" htmlFor={`${id}-confirm`}>
              Confirm passphrase
            </label>
            <input
              id={`${id}-confirm`}
              type="password"
              autoComplete="new-password"
              className="tv-settings__input tv-mono"
              value={confirmPassphrase}
              onChange={(e) => setConfirmPassphrase(e.target.value)}
            />
            <div className="tv-sync__inline">
              <button
                type="button"
                className="tv-btn tv-btn--primary"
                disabled={confirmPassphrase !== passphrase || connectionMissing || busy || unsaved}
                onClick={() => void unlock(true)}
              >
                {running ? 'Initialising…' : 'Initialise bucket'}
              </button>
              <button type="button" className="tv-btn tv-btn--secondary" disabled={busy} onClick={clear}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <div className="tv-sync__inline">
            <input
              id={id}
              type="password"
              autoComplete="new-password"
              className="tv-settings__input tv-mono"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
            />
            <button
              type="button"
              className="tv-btn tv-btn--primary"
              disabled={passphrase === '' || connectionMissing || busy || unsaved}
              onClick={() => void unlock(false)}
            >
              {running ? 'Checking…' : 'Unlock bucket'}
            </button>
          </div>
        )}
        <div className="tv-settings__hints">
          <NoticeLine notice={state.notices[section]} />
          {connectionMissing ? (
            <span className="tv-settings__hint">Set up the connection and the secret first.</span>
          ) : unsaved ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Save the connection first: it has unsaved edits.
            </span>
          ) : (
            <span className="tv-settings__hint">
              A new bucket needs at least 12 characters. Deriving the keys takes a few seconds.
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
