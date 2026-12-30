import type {
  SyncApiError,
  SyncApiErrorCode,
  SyncError,
  SyncErrorCode,
  SyncMissing,
  SyncStorage,
  SyncStorageField,
} from '@claudescope/shared';
import { ApiError } from '../../../api/client.js';

export const API_ERROR_TEXT: Record<SyncApiErrorCode, string> = {
  'invalid-body': 'The request was malformed.',
  'not-configured': 'This storage is not set up yet.',
  'download-off': 'Download is off, so there is nothing to pull.',
  'invalid-secret': 'That secret access key is not valid.',
  'invalid-passphrase': 'A new passphrase needs at least 12 characters.',
  'not-initialized': 'This bucket has no sync data yet.',
  'wrong-passphrase': 'Wrong passphrase for this bucket.',
  'kdf-mismatch':
    'The bucket’s key settings differ from the ones saved here. Delete the local keys or check the bucket.',
  busy: 'Another passphrase check is running. Try again in a moment.',
  'bucket-invalid': 'The bucket holds sync data this version can’t read.',
  'bucket-too-new': 'The bucket was set up by a newer Claudescope. Update this one.',
  s3: 'The storage provider refused the request.',
  'local-io': 'Could not write the sync files in the state dir.',
  'invalid-project': 'The project was rejected.',
  'invalid-storage': 'Some fields are invalid.',
  'duplicate-storage': 'Another storage already uses this bucket.',
  'unknown-storage': 'This storage no longer exists.',
  'storage-from-env':
    'Environment variables define this storage. Unset the $CLAUDESCOPE_SYNC_* variables and restart to remove it.',
  'invalid-id': 'Unknown machine id.',
  'local-machine': 'This machine can’t be forgotten.',
  'download-on': 'Turn download off before deleting downloaded data.',
  'download-forced-by-env': 'Download is forced on by $CLAUDESCOPE_SYNC_DOWNLOAD.',
  'mirror-busy': 'A pull or forget is running. Try again in a moment.',
  'purge-incomplete': 'Some uploads were still in the bucket after the purge. Run it again.',
  'purge-failed': 'The purge failed; see the server log. Run it again to finish it.',
  'purge-running': 'A purge is running. Try again once it ends.',
};

const SYNC_ERROR_TEXT: Record<SyncErrorCode, string> = {
  'cloned-state-dir':
    'Another install with the same machine id wrote this machine’s manifest (a copied ~/.claudescope?). Pushing is stopped so neither copy overwrites the other.',
  'manifest-missing':
    'This machine’s manifest is gone from the bucket although it pushed there before. Pushing is stopped so the uploaded history is kept.',
  'manifest-unreadable':
    'This machine’s manifest can’t be read: it does not open with the current passphrase, is malformed, or was written by a newer Claudescope.',
  'manifest-too-large': 'The next manifest would be larger than a reader accepts. Nothing was uploaded.',
  'previous-shared-file':
    'The uploaded copy of a shared file could not be read back from the bucket. Nothing was uploaded.',
  'clock-skew':
    'This machine’s clock differs from the server’s by more than 15 minutes. Correct the system clock and retry.',
  s3: 'The storage server rejected a request.',
  network: 'The storage server could not be reached.',
  certificate:
    'The server’s certificate is not trusted. For a private certificate authority, set the certificate file of this storage.',
  'not-configured': 'This storage is not fully set up.',
  'passphrase-needed': 'Enter the passphrase of this bucket.',
  unknown: 'Sync failed with an unexpected error; see the server log.',
};

export const MISSING_LABEL: Record<SyncMissing, string> = {
  endpoint: 'an endpoint',
  bucket: 'a bucket',
  accessKeyId: 'an access key ID',
  secretAccessKey: 'a secret access key',
  passphrase: 'the passphrase',
  caFile: 'a readable certificate file',
  ownBucket: 'a bucket that no other storage uses',
};

export const FIELD_ENV_VAR: Partial<Record<SyncStorageField, string>> = {
  endpoint: 'CLAUDESCOPE_SYNC_ENDPOINT',
  region: 'CLAUDESCOPE_SYNC_REGION',
  bucket: 'CLAUDESCOPE_SYNC_BUCKET',
  accessKeyId: 'CLAUDESCOPE_SYNC_ACCESS_KEY_ID',
  caFile: 'CLAUDESCOPE_SYNC_CA_FILE',
  download: 'CLAUDESCOPE_SYNC_DOWNLOAD',
};

export type FieldErrors = Partial<Record<SyncStorageField, string>>;

export interface Failure {
  code?: SyncApiErrorCode;
  text: string;
  fields?: FieldErrors;
}

function isApiErrorCode(v: unknown): v is SyncApiErrorCode {
  return typeof v === 'string' && Object.hasOwn(API_ERROR_TEXT, v);
}

export function missingText(missing: SyncMissing[]): string {
  return missing.map((m) => MISSING_LABEL[m]).join(', ');
}

export function syncErrorText(e: SyncError): string {
  const text = SYNC_ERROR_TEXT[e.code] ?? e.message;
  return e.s3Code ? `${text} (${e.s3Code}${e.httpStatus ? `, HTTP ${e.httpStatus}` : ''})` : text;
}

export function describeFailure(err: unknown): Failure {
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.body) as Partial<SyncApiError>;
      if (isApiErrorCode(body.error)) {
        let text = API_ERROR_TEXT[body.error];
        if (body.error === 's3' && body.syncError) text = syncErrorText(body.syncError);
        if (body.error === 'not-configured' && body.missing?.length) {
          text = `${text} It needs ${missingText(body.missing)}.`;
        }
        return { code: body.error, text, fields: body.fields };
      }
    } catch {}
    return { text: `Request failed (HTTP ${err.status}).` };
  }
  return { text: 'Request failed: the server could not be reached.' };
}

/** Names need not be unique, buckets are. */
export function storageLabel(storage: SyncStorage, storages: SyncStorage[]): string {
  const shared = storages.some((s) => s.id !== storage.id && s.name === storage.name);
  return shared ? `${storage.name} (${storage.bucket}, ${storage.endpoint})` : storage.name;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
