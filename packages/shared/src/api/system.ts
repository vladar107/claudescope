export interface SourceInfo {
  id: string;
  label: string;
  path: string;
}

export type SourcesResponse = SourceInfo[];

export interface ReindexResponse {
  reindexed: number;
  failed: number;
  durationMs: number;
}

export interface IndexingProgress {
  processed: number;
  total: number;
  /** The files are read again after an upgrade; the index already serves their earlier rows. */
  reload?: true;
}

export interface HealthResponse {
  status: 'ok';
  version: string;
  ready: boolean;
  dataVersion: number;
  indexing?: IndexingProgress;
  updateAvailable?: string;
  indexer?: Pick<IndexerStatus, 'state' | 'paused' | 'intervalMs'>;
}

export type SettingSource = 'env' | 'file' | 'default';

export type SettingValue = string | number | boolean;

export interface EditableSetting {
  key: string;
  label: string;
  group: 'sources' | 'indexing' | 'startup' | 'sync' | 'security' | 'keep';
  type: 'path' | 'number' | 'boolean' | 'string';
  envVar?: string;
  effective: SettingValue;
  source: SettingSource;
  fileValue?: SettingValue;
  defaultValue: SettingValue;
  live: boolean;
  exists?: boolean;
  connectorId?: string;
}

export interface ReadOnlySetting {
  key: string;
  label: string;
  envVar?: string;
  value: string | number;
  source: SettingSource;
}

export interface SettingsResponse {
  schemaVersion: number;
  editable: EditableSetting[];
  readOnly: ReadOnlySetting[];
}

export interface SettingsUpdateRequest {
  set: Record<string, SettingValue | null>;
}

export interface SettingsUpdateResponse {
  settings: SettingsResponse;
  applied: { key: string; live: boolean }[];
  warnings: { key: string; message: string }[];
}

export interface IndexerStatus {
  state: 'building' | 'watching' | 'paused' | 'indexing';
  paused: boolean;
  intervalMs: number;
  lastPassAt: string | null;
  lastPass: ReindexResponse | null;
  rebuilding: boolean;
}

export interface RebuildStartedResponse {
  started: true;
}

export interface PricingRefreshResponse {
  fetchedAt: string;
  modelCount: number;
  changed: number;
  path: string;
}

export interface SystemInfoResponse {
  version: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  installMethod: 'npm' | 'brew' | 'nix';
  updateCommand: string;
  startedAt: string;
  dataVersion: number;
}
