export type SyncErrorCode =
  | 'cloned-state-dir'
  | 'manifest-missing'
  | 'manifest-unreadable'
  | 'manifest-too-large'
  | 'previous-shared-file'
  | 'clock-skew'
  | 's3'
  | 'network'
  | 'certificate'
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

/** A project that another storage takes over, as the last push of the storage it leaves saw it. */
export interface SyncLeavingProject {
  cwd: string;
  filesLeft: number;
  /** Of these, files that also hold a session of a project that does not leave. */
  sharedFiles: number;
}

export interface SyncMovedProject {
  cwd: string;
  /** Absent until the storage has deleted the last object. */
  at?: string;
  /** Uploaded files of unknown project that stayed in the storage. */
  unknownFiles: number;
}

export interface SyncStatus {
  running: { push: boolean; pull: boolean; purge: boolean };
  lastPush?: SyncPushStatus;
  lastPull?: SyncPullStatus;
  lastPushError?: SyncError;
  lastPullError?: SyncError;
  bucketBytes: number;
  /** Projects of this machine that the storage holds, whether they still upload to it or not. */
  uploaded: string[];
  leaving: SyncLeavingProject[];
  moved: SyncMovedProject[];
}

export type SyncMissing =
  | 'endpoint'
  | 'bucket'
  | 'accessKeyId'
  | 'secretAccessKey'
  | 'passphrase'
  | 'caFile'
  | 'ownBucket';

export type SyncStorageField = 'name' | 'endpoint' | 'region' | 'bucket' | 'accessKeyId' | 'caFile' | 'download';

export interface SyncStorage {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  /** Path of a PEM file with the certificate authority of the endpoint, or ''. */
  caFile: string;
  download: boolean;
  /** Fields that an environment variable sets, so that saving them has no effect. */
  envFields: SyncStorageField[];
  secretSet: boolean;
  secretFromEnv: boolean;
  keysSet: boolean;
  missing: SyncMissing[];
  forgotten: { id: string; name?: string }[];
  status: SyncStatus;
}

export type SyncMoveState = 'uploading' | 'deleting' | 'done';

export interface SyncMove {
  cwd: string;
  from: string;
  to: string;
  state: SyncMoveState;
  filesLeft?: number;
  sharedFiles?: number;
  unknownFiles?: number;
  at?: string;
}

export interface SyncResponse {
  machineId: string;
  pushIntervalMs: number;
  pullIntervalMs: number;
  storages: SyncStorage[];
  /** Removed storages whose downloads are still on this machine. */
  kept: { id: string; name: string }[];
  /** Projects that upload; every other project uploads nowhere. */
  projects: { cwd: string; storage: string }[];
  moves: SyncMove[];
}

export type SyncStorageRequest = Partial<{
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  caFile: string;
  download: boolean;
}>;

export interface SyncStorageCreatedResponse extends SyncResponse {
  created: string;
}

export interface SyncStorageRemoveRequest {
  deleteDownloaded: boolean;
}

export interface SyncCredentialsRequest {
  secretAccessKey: string | null;
}

export interface SyncPassphraseRequest {
  passphrase: string;
  create?: boolean;
}

export interface SyncProjectRequest {
  cwd: string;
  storage: string | null;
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
  | 'invalid-project'
  | 'invalid-storage'
  | 'duplicate-storage'
  | 'unknown-storage'
  | 'storage-from-env'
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
  fields?: Partial<Record<SyncStorageField, string>>;
}
