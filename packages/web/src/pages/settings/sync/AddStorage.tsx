import { useState } from 'react';
import type { SyncStorageRequest } from '@claudescope/shared';
import { api } from '../../../api/client.js';
import { NoticeLine } from './NoticeLine.js';
import { StorageFields, type ConnectionField, type ConnectionValues } from './StorageFields.js';
import type { FieldErrors } from './text.js';
import type { SyncState } from './useSync.js';

const EMPTY: ConnectionValues = {
  name: '',
  endpoint: '',
  bucket: '',
  region: '',
  accessKeyId: '',
  caFile: '',
};
const SCOPE = 'new-storage';

interface AddStorageProps {
  state: SyncState;
  onCreated: (id: string) => void;
  onCancel?: () => void;
}

export function AddStorage({ state, onCreated, onCancel }: AddStorageProps) {
  const [values, setValues] = useState(EMPTY);
  const [errors, setErrors] = useState<FieldErrors>({});
  const busy = state.busy[SCOPE] !== undefined;

  const create = async () => {
    const req: SyncStorageRequest = {};
    for (const [key, value] of Object.entries(values)) {
      if (value.trim() !== '') req[key as ConnectionField] = value.trim();
    }
    setErrors({});
    const result = await state.mutate(SCOPE, 'create', () => api.createSyncStorage(req));
    if (result.ok) onCreated(result.value.created);
    else setErrors(result.failure.fields ?? {});
  };

  return (
    <form
      className="tv-card tv-settings__card"
      aria-label="Add storage"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <h3 className="tv-settings__card-title">Add Storage</h3>
      <p className="tv-settings__desc">
        Any S3-compatible bucket: Cloudflare R2, AWS S3, MinIO. Use a bucket for Claudescope alone.
        The secret access key and the passphrase follow in the next step.
      </p>
      <StorageFields
        idPrefix="tv-sync-new"
        values={values}
        errors={errors}
        requireAll
        onChange={(field, value) => {
          setValues((v) => ({ ...v, [field]: value }));
          setErrors((all) => ({ ...all, [field]: undefined }));
        }}
      />
      <div className="tv-sync__inline">
        <button type="submit" className="tv-btn tv-btn--primary" disabled={busy}>
          {busy ? 'Adding…' : 'Add storage'}
        </button>
        {onCancel ? (
          <button type="button" className="tv-btn tv-btn--secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
      <NoticeLine notice={state.notices[`${SCOPE}:create`]} />
    </form>
  );
}
