import { X509Certificate, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncStorageField } from '@claudescope/shared';
import { expandHome } from '../config.js';
import { isMachineId } from '../machine.js';
import { DEFAULT_STORAGE, isStorageId, mirrorDirOf } from '../mirror-dirs.js';
import {
  resolveSetting,
  saveSettings,
  syncAccessKeyId,
  syncBucket,
  syncCaFile,
  syncDownload,
  syncEndpoint,
  syncRegion,
  validateSettingsPatch,
  type SettingKey,
} from '../settings.js';
import { readJsonObject, writeJsonFile } from './state-files.js';
import { SYNC_STATE_DIR, normalizeEndpoint } from './upload-state.js';

export { DEFAULT_STORAGE };

const STORAGES_PATH = join(SYNC_STATE_DIR, 'storages.json');
const PREFS_PATH = join(SYNC_STATE_DIR, 'sync.json');
const STORAGES_SCHEMA = 1;
const MAX_STORAGE_NAME = 64;
const MAX_CA_FILE_BYTES = 1024 * 1024;
const PEM_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export interface Storage {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  caFile: string;
  download: boolean;
}

export type StorageValues = Omit<Storage, 'id'>;

export interface SyncPrefs {
  projects: string[];
  forgotten: string[];
}

interface StoragesFile {
  /** The connection of the default storage is in the settings, which have no place for a name. */
  defaultName: string;
  storages: Storage[];
  kept: { id: string; name: string }[];
}

const SETTING_OF: Record<Exclude<SyncStorageField, 'name'>, SettingKey> = {
  endpoint: 'syncEndpoint',
  region: 'syncRegion',
  bucket: 'syncBucket',
  accessKeyId: 'syncAccessKeyId',
  caFile: 'syncCaFile',
  download: 'syncDownload',
};
const CONNECTION_FIELDS = Object.keys(SETTING_OF) as (keyof typeof SETTING_OF)[];

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function parseStorage(v: unknown): Storage | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!isStorageId(o.id) || o.id === DEFAULT_STORAGE) return null;
  const values: StorageValues = {
    name: text(o.name),
    endpoint: text(o.endpoint),
    region: text(o.region) || 'auto',
    bucket: text(o.bucket),
    accessKeyId: text(o.accessKeyId),
    caFile: text(o.caFile),
    download: o.download === true,
  };
  return Object.keys(storageErrors(values)).length === 0 ? { id: o.id, ...values } : null;
}

function readStorages(): StoragesFile {
  const o = readJsonObject(STORAGES_PATH);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const storages = new Map<string, Storage>();
  for (const v of list(o?.storages)) {
    const s = parseStorage(v);
    if (s && !storages.has(s.id)) storages.set(s.id, s);
  }
  const kept = new Map<string, { id: string; name: string }>();
  for (const v of list(o?.kept)) {
    const { id, name } = (v ?? {}) as Record<string, unknown>;
    if (isStorageId(id) && !storages.has(id)) kept.set(id, { id, name: text(name) || id });
  }
  return { defaultName: text(o?.defaultName), storages: [...storages.values()], kept: [...kept.values()] };
}

function writeStorages(change: Partial<StoragesFile>): void {
  writeJsonFile(STORAGES_PATH, { schema: STORAGES_SCHEMA, ...readStorages(), ...change });
}

function defaultStorage(name: string): Storage | null {
  const s = {
    endpoint: syncEndpoint(),
    region: syncRegion(),
    bucket: syncBucket(),
    accessKeyId: syncAccessKeyId(),
    caFile: syncCaFile(),
    download: syncDownload(),
  };
  if (s.endpoint === '' && s.bucket === '' && s.accessKeyId === '') return null;
  return { id: DEFAULT_STORAGE, name: name || s.bucket || 'Storage', ...s };
}

/** The default storage comes first when it is set up. */
export function syncStorages(): Storage[] {
  const { defaultName, storages } = readStorages();
  const first = defaultStorage(defaultName);
  return first ? [first, ...storages] : storages;
}

export function syncStorage(id: string): Storage | null {
  return syncStorages().find((s) => s.id === id) ?? null;
}

export function sameBucket(
  a: { endpoint: string; bucket: string },
  b: { endpoint: string; bucket: string },
): boolean {
  return a.bucket === b.bucket && normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint);
}

/** Two storages on one bucket would overwrite each other's manifest, so only the first one runs. */
export function hasOwnBucket(storage: Storage): boolean {
  const first = syncStorages().find((s) => sameBucket(s, storage));
  return first === undefined || first.id === storage.id;
}

export function envFieldsOf(id: string): SyncStorageField[] {
  if (id !== DEFAULT_STORAGE) return [];
  return CONNECTION_FIELDS.filter((f) => resolveSetting(SETTING_OF[f]).source === 'env');
}

export type StorageErrors = Partial<Record<SyncStorageField, string>>;

/** The certificates in the file, or null when it holds none that can be read. */
export function readCaFile(path: string): string[] | null {
  try {
    const file = expandHome(path);
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_CA_FILE_BYTES) return null;
    const certs = readFileSync(file, 'utf8').match(PEM_RE);
    if (!certs) return null;
    for (const cert of certs) new X509Certificate(cert);
    return certs;
  } catch {
    return null;
  }
}

function storageErrors(values: StorageValues): StorageErrors {
  const errors: StorageErrors = {};
  if ([...values.name].length > MAX_STORAGE_NAME) errors.name = `must be at most ${MAX_STORAGE_NAME} characters`;
  if (/\p{Cc}/u.test(values.name)) errors.name = 'must not contain control characters';
  const patch: Record<string, unknown> = {};
  for (const field of CONNECTION_FIELDS) {
    // An optional field that is empty has its default.
    if ((field === 'caFile' || field === 'region') && values[field] === '') continue;
    patch[SETTING_OF[field]] = values[field];
  }
  const invalid = validateSettingsPatch(patch).errors;
  for (const field of CONNECTION_FIELDS) {
    const message = invalid[SETTING_OF[field]];
    if (message !== undefined) errors[field] = message;
  }
  return errors;
}

export type SaveStorageResult =
  | { ok: true; id: string }
  | { ok: false; error: 'invalid-storage'; fields: StorageErrors }
  | { ok: false; error: 'duplicate-storage' | 'unknown-storage' };

const EMPTY: StorageValues = {
  name: '',
  endpoint: '',
  region: '',
  bucket: '',
  accessKeyId: '',
  caFile: '',
  download: false,
};

function merge(base: StorageValues, input: Record<string, unknown>): { values: StorageValues; fields: StorageErrors } {
  const values = { ...base };
  const fields: StorageErrors = {};
  for (const field of ['name', 'endpoint', 'region', 'bucket', 'accessKeyId', 'caFile'] as const) {
    const v = input[field];
    if (v === undefined) continue;
    if (typeof v === 'string') values[field] = v.trim();
    else fields[field] = 'must be text';
  }
  if (typeof input.download === 'boolean') values.download = input.download;
  else if (input.download !== undefined) fields.download = 'must be true or false';
  return { values, fields };
}

function check(values: StorageValues, fields: StorageErrors, before: StorageValues, id: string | null): SaveStorageResult | null {
  const errors = { ...storageErrors(values), ...fields };
  if (!errors.caFile && values.caFile !== '' && values.caFile !== before.caFile && !readCaFile(values.caFile)) {
    errors.caFile = 'is not a readable PEM certificate file';
  }
  if (Object.keys(errors).length > 0) return { ok: false, error: 'invalid-storage', fields: errors };
  if (syncStorages().some((s) => s.id !== id && sameBucket(s, values))) return { ok: false, error: 'duplicate-storage' };
  return null;
}

function store(id: string, values: StorageValues): void {
  const file = readStorages();
  if (id !== DEFAULT_STORAGE) {
    const next: Storage = { id, ...values, name: values.name || values.bucket, region: values.region || 'auto' };
    const at = file.storages.findIndex((s) => s.id === id);
    writeStorages({ storages: at < 0 ? [...file.storages, next] : file.storages.with(at, next) });
    return;
  }
  const env = new Set(envFieldsOf(id));
  const patch: Partial<Record<SettingKey, string | boolean | null>> = {};
  for (const field of CONNECTION_FIELDS) {
    if (!env.has(field)) patch[SETTING_OF[field]] = values[field] === '' ? null : values[field];
  }
  saveSettings(patch);
  if (values.name !== file.defaultName) writeStorages({ defaultName: values.name });
}

export function createStorage(input: Record<string, unknown>): SaveStorageResult {
  const { values, fields } = merge(EMPTY, input);
  const refused = check(values, fields, EMPTY, null);
  if (refused) return refused;
  // The first storage is the one that the settings and the environment variables name. A mirror with
  // the downloads of an earlier one belongs to that one.
  const first = syncStorages().length === 0 && !existsSync(mirrorDirOf(DEFAULT_STORAGE));
  const id = first ? DEFAULT_STORAGE : randomBytes(4).toString('hex');
  // An earlier storage with this id can have left its projects, when only its variables were unset.
  savePrefs(id, { projects: [], forgotten: [] });
  store(id, values);
  return { ok: true, id };
}

export function updateStorage(id: string, input: Record<string, unknown>): SaveStorageResult {
  const before = syncStorage(id);
  if (!before) return { ok: false, error: 'unknown-storage' };
  // Without a name of its own, the default storage is shown by its bucket.
  const base = id === DEFAULT_STORAGE ? { ...before, name: readStorages().defaultName } : before;
  const { values, fields } = merge(base, input);
  const { name, endpoint, region, bucket, accessKeyId, caFile, download } = values;
  const next: StorageValues = { name, endpoint, region, bucket, accessKeyId, caFile, download };
  for (const field of envFieldsOf(id)) Object.assign(next, { [field]: before[field] });
  const refused = check(next, fields, before, id);
  if (refused) return refused;
  store(id, next);
  return { ok: true, id };
}

/** Forgets the connection and the projects of a storage. What was downloaded from it counts as kept. */
export function dropStorage(storage: Storage): void {
  const { id, name } = storage;
  savePrefs(id, { projects: [], forgotten: [] });
  const file = readStorages();
  const kept = [...file.kept.filter((k) => k.id !== id), ...(existsSync(mirrorDirOf(id)) ? [{ id, name }] : [])];
  writeStorages({
    kept,
    storages: file.storages.filter((s) => s.id !== id),
    defaultName: id === DEFAULT_STORAGE ? '' : file.defaultName,
  });
  if (id === DEFAULT_STORAGE) saveSettings(Object.fromEntries(CONNECTION_FIELDS.map((f) => [SETTING_OF[f], null])));
}

function hasDownloads(id: string): boolean {
  try {
    return readdirSync(mirrorDirOf(id)).length > 0;
  } catch {
    return false;
  }
}

export function keepMirror({ id, name }: { id: string; name: string }): void {
  const { kept } = readStorages();
  if (!existsSync(mirrorDirOf(id)) || kept.some((k) => k.id === id)) return;
  writeStorages({ kept: [...kept, { id, name }] });
}

export function keptMirrors(): { id: string; name: string }[] {
  const active = new Set(syncStorages().map((s) => s.id));
  const { kept, defaultName } = readStorages();
  // Clearing its settings or variables, instead of removing the storage, leaves its downloads too.
  if (!kept.some((k) => k.id === DEFAULT_STORAGE) && hasDownloads(DEFAULT_STORAGE)) {
    kept.push({ id: DEFAULT_STORAGE, name: defaultName || 'Earlier storage' });
  }
  return kept.filter((k) => !active.has(k.id));
}

export function dropKept(id: string): void {
  const { kept } = readStorages();
  if (kept.some((k) => k.id === id)) writeStorages({ kept: kept.filter((k) => k.id !== id) });
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((p): p is string => typeof p === 'string' && p !== ''))];
}

function parsePrefs(v: unknown): SyncPrefs {
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  return { projects: strings(o.projects), forgotten: strings(o.forgotten).filter(isMachineId) };
}

/** The default storage's are at the top of the file, where versions with one storage read them. */
function readPrefs(): Map<string, SyncPrefs> {
  const o = readJsonObject(PREFS_PATH) ?? {};
  const all = new Map([[DEFAULT_STORAGE, parsePrefs(o)]]);
  if (typeof o.storages === 'object' && o.storages !== null) {
    for (const [id, v] of Object.entries(o.storages)) {
      if (isStorageId(id) && id !== DEFAULT_STORAGE) all.set(id, parsePrefs(v));
    }
  }
  const taken = new Set<string>();
  for (const prefs of all.values()) {
    prefs.projects = prefs.projects.filter((p) => !taken.has(p));
    for (const p of prefs.projects) taken.add(p);
  }
  return all;
}

function writePrefs(all: Map<string, SyncPrefs>): void {
  const others = [...all].filter(([id, p]) => id !== DEFAULT_STORAGE && p.projects.length + p.forgotten.length > 0);
  writeJsonFile(PREFS_PATH, {
    ...(all.get(DEFAULT_STORAGE) ?? parsePrefs(null)),
    ...(others.length > 0 ? { storages: Object.fromEntries(others) } : {}),
  });
}

function savePrefs(id: string, prefs: SyncPrefs): void {
  writePrefs(readPrefs().set(id, prefs));
}

export function loadSyncPrefs(id: string = DEFAULT_STORAGE): SyncPrefs {
  return readPrefs().get(id) ?? parsePrefs(null);
}

/** The storage of every project that uploads. */
export function projectStorages(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, prefs] of readPrefs()) for (const cwd of prefs.projects) out.set(cwd, id);
  return out;
}

/** Makes these the only projects of the storage, and takes them from any other one. */
export function saveProjects(projects: readonly string[], id: string = DEFAULT_STORAGE): void {
  const all = readPrefs();
  const own = strings(projects);
  for (const prefs of all.values()) prefs.projects = prefs.projects.filter((p) => !own.includes(p));
  all.set(id, { forgotten: all.get(id)?.forgotten ?? [], projects: own });
  writePrefs(all);
}

export function assignProject(cwd: string, id: string | null): void {
  const all = readPrefs();
  for (const [other, prefs] of all) {
    if (other !== id) prefs.projects = prefs.projects.filter((p) => p !== cwd);
  }
  if (id !== null) {
    const prefs = all.get(id) ?? parsePrefs(null);
    if (!prefs.projects.includes(cwd)) prefs.projects.push(cwd);
    all.set(id, prefs);
  }
  writePrefs(all);
}

export function addForgotten(machineId: string, id: string = DEFAULT_STORAGE): void {
  if (!isMachineId(machineId)) throw new Error('not a machine id');
  const prefs = loadSyncPrefs(id);
  if (prefs.forgotten.includes(machineId)) return;
  savePrefs(id, { ...prefs, forgotten: [...prefs.forgotten, machineId] });
}

export function removeForgotten(machineId: string, id: string = DEFAULT_STORAGE): void {
  const prefs = loadSyncPrefs(id);
  if (!prefs.forgotten.includes(machineId)) return;
  savePrefs(id, { ...prefs, forgotten: prefs.forgotten.filter((f) => f !== machineId) });
}
