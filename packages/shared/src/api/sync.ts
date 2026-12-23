export type SyncErrorCode =
  | 'cloned-state-dir'
  | 'manifest-missing'
  | 'manifest-unreadable'
  | 'manifest-too-large'
  | 'previous-shared-file'
  | 'clock-skew'
  | 's3'
  | 'network'
  | 'not-configured'
  | 'passphrase-needed'
  | 'unknown';

export interface SyncError {
  code: SyncErrorCode;
  message: string;
  at: string;
  s3Code?: string;
  httpStatus?: number;
}

export interface SyncPushStatus {
  at: string;
  outcome: 'pushed' | 'unchanged' | 'skipped' | 'failed';
  filesUploaded: number;
  segmentsUploaded: number;
  bytesUploaded: number;
  skippedFiles: number;
}

export interface SyncPullMachine {
  machineId: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'absent';
  reason?: string;
}

export interface SyncPullStatus {
  at: string;
  outcome: 'done' | 'failed';
  machines: SyncPullMachine[];
  bytesDownloaded: number;
  filesWritten: number;
  filesPruned: number;
}

export interface SyncStatus {
  running: { push: boolean; pull: boolean; purge: boolean };
  lastPush?: SyncPushStatus;
  lastPull?: SyncPullStatus;
  lastPushError?: SyncError;
  lastPullError?: SyncError;
  bucketBytes: number;
}

export type SyncMissing = 'endpoint' | 'bucket' | 'accessKeyId' | 'secretAccessKey' | 'passphrase';

export interface SyncResponse {
  machineId: string;
  target: { endpoint: string; region: string; bucket: string; accessKeyId: string } | null;
  secretSet: boolean;
  keysSet: boolean;
  missing: SyncMissing[];
  download: boolean;
  pushIntervalMs: number;
  pullIntervalMs: number;
  projects: string[];
  forgotten: { id: string; name?: string }[];
  status: SyncStatus;
}

export interface SyncCredentialsRequest {
  secretAccessKey: string | null;
}

export interface SyncPassphraseRequest {
  passphrase: string;
  create?: boolean;
}

export interface SyncProjectsRequest {
  projects: string[];
}

export interface SyncRunStartedResponse {
  started: true;
}

export interface SyncPurgeResponse extends SyncResponse {
  purged: { objectsDeleted: number; bytesDeleted: number };
}

export type SyncApiErrorCode =
  | 'invalid-body'
  | 'not-configured'
  | 'download-off'
  | 'invalid-secret'
  | 'invalid-passphrase'
  | 'not-initialized'
  | 'wrong-passphrase'
  | 'kdf-mismatch'
  | 'busy'
  | 'bucket-invalid'
  | 'bucket-too-new'
  | 's3'
  | 'local-io'
  | 'invalid-projects'
  | 'invalid-id'
  | 'local-machine'
  | 'download-on'
  | 'download-forced-by-env'
  | 'mirror-busy'
  | 'purge-incomplete'
  | 'purge-failed'
  | 'purge-running';

export interface SyncApiError {
  error: SyncApiErrorCode;
  missing?: SyncMissing[];
  syncError?: SyncError;
}
