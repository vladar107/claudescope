import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { SettingSource, SettingValue } from '@claudescope/shared';
import {
  CLAUDESCOPE_HOME,
  STATE_FILE_MODE,
  ensureStateDir,
  expandHome,
  firstExisting,
} from './config.js';
import { isValidBucketName } from './sync/s3.js';

export const SETTINGS_SCHEMA_VERSION = 1;

export const SETTINGS_PATH = join(CLAUDESCOPE_HOME, 'settings.json');

export const MAX_MACHINE_NAME = 64;

export const MIN_SYNC_INTERVAL_MS = 60_000;

export const MAX_TIMER_MS = 2_147_483_647;

export type SettingKey =
  | 'claudeProjectsDir'
  | 'codexSessionsDir'
  | 'junieSessionsDir'
  | 'piSessionsDir'
  | 'opencodeDataDir'
  | 'opencodeDbPath'
  | 'opencodeConfigDir'
  | 'copilotSessionsDir'
  | 'grokSessionsDir'
  | 'freehandSessionsDir'
  | 'antigravityCliDir'
  | 'antigravityDir'
  | 'reindexIntervalMs'
  | 'openBrowser'
  | 'machineName'
  | 'syncEndpoint'
  | 'syncRegion'
  | 'syncBucket'
  | 'syncAccessKeyId'
  | 'syncCaFile'
  | 'syncCompress'
  | 'syncDownload'
  | 'syncPushIntervalMs'
  | 'syncPullIntervalMs'
  | 'securityChecks'
  | 'keepDeletedSessions'
  | 'keepMaxAgeDays'
  | 'keepMaxSizeMb';

export interface SettingDef {
  key: SettingKey;
  envVar: string | null;
  kind: 'path' | 'number' | 'boolean' | 'string';
  label: string;
  group: 'sources' | 'indexing' | 'startup' | 'sync' | 'security' | 'keep';
  maxLength?: number;
  minValue?: number;
  /** Of a number. Milliseconds without it. */
  unit?: 'days' | 'MB';
  format?: { test: (v: string) => boolean; message: string };
  connectorId?: string;
  live: boolean;
  defaultValue: () => SettingValue;
}

export const SETTING_DEFS: readonly SettingDef[] = [
  {
    key: 'claudeProjectsDir',
    envVar: 'CLAUDE_PROJECTS_DIR',
    kind: 'path',
    label: 'Claude Code projects',
    group: 'sources',
    connectorId: 'claude-code',
    live: true,
    defaultValue: () => join(homedir(), '.claude', 'projects'),
  },
  {
    key: 'codexSessionsDir',
    envVar: 'CODEX_SESSIONS_DIR',
    kind: 'path',
    label: 'Codex sessions',
    group: 'sources',
    connectorId: 'codex',
    live: true,
    defaultValue: () => join(homedir(), '.codex', 'sessions'),
  },
  {
    key: 'junieSessionsDir',
    envVar: 'JUNIE_SESSIONS_DIR',
    kind: 'path',
    label: 'Junie sessions',
    group: 'sources',
    connectorId: 'junie',
    live: true,
    defaultValue: () => join(homedir(), '.junie', 'sessions'),
  },
  {
    key: 'piSessionsDir',
    envVar: 'PI_SESSIONS_DIR',
    kind: 'path',
    label: 'pi sessions',
    group: 'sources',
    connectorId: 'pi',
    live: true,
    defaultValue: () => join(homedir(), '.pi', 'agent', 'sessions'),
  },
  {
    key: 'opencodeDataDir',
    envVar: 'OPENCODE_DATA_DIR',
    kind: 'path',
    label: 'opencode data dir',
    group: 'sources',
    connectorId: 'opencode',
    live: true,
    defaultValue: () =>
      expandHome(
        join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'opencode'),
      ),
  },
  {
    key: 'opencodeDbPath',
    envVar: 'OPENCODE_DB_PATH',
    kind: 'path',
    label: 'opencode database',
    group: 'sources',
    connectorId: 'opencode',
    live: true,
    defaultValue: () => join(opencodeDataDir(), 'opencode.db'),
  },
  {
    key: 'opencodeConfigDir',
    envVar: 'OPENCODE_CONFIG_DIR',
    kind: 'path',
    label: 'opencode config dir',
    group: 'sources',
    connectorId: 'opencode',
    live: true,
    defaultValue: () =>
      expandHome(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')),
  },
  {
    key: 'copilotSessionsDir',
    envVar: 'COPILOT_SESSIONS_DIR',
    kind: 'path',
    label: 'Copilot sessions',
    group: 'sources',
    connectorId: 'copilot',
    live: true,
    defaultValue: () => join(homedir(), '.copilot', 'session-state'),
  },
  {
    key: 'grokSessionsDir',
    envVar: 'GROK_SESSIONS_DIR',
    kind: 'path',
    label: 'Grok sessions',
    group: 'sources',
    connectorId: 'grok',
    live: true,
    defaultValue: () => join(homedir(), '.grok', 'sessions'),
  },
  {
    key: 'freehandSessionsDir',
    envVar: 'FREEHAND_SESSIONS_DIR',
    kind: 'path',
    label: 'FreeHand sessions',
    group: 'sources',
    connectorId: 'freehand',
    live: true,
    defaultValue: () => join(expandHome(process.env.FREEHAND_HOME || join(homedir(), '.freehand')), 'sessions'),
  },
  {
    key: 'antigravityCliDir',
    envVar: 'ANTIGRAVITY_CLI_DIR',
    kind: 'path',
    label: 'Antigravity (CLI)',
    group: 'sources',
    connectorId: 'antigravity',
    live: true,
    defaultValue: () => join(homedir(), '.gemini', 'antigravity-cli'),
  },
  {
    key: 'antigravityDir',
    envVar: 'ANTIGRAVITY_DIR',
    kind: 'path',
    label: 'Antigravity (desktop)',
    group: 'sources',
    connectorId: 'antigravity',
    live: true,
    defaultValue: () => join(homedir(), '.gemini', 'antigravity'),
  },
  {
    key: 'reindexIntervalMs',
    envVar: 'REINDEX_INTERVAL_MS',
    kind: 'number',
    label: 'Auto-reindex interval (ms)',
    group: 'indexing',
    live: true,
    defaultValue: () => 15000,
  },
  {
    key: 'openBrowser',
    envVar: null,
    kind: 'boolean',
    label: 'Open browser on start',
    group: 'startup',
    live: false,
    defaultValue: () => true,
  },
  {
    key: 'machineName',
    envVar: 'CLAUDESCOPE_MACHINE_NAME',
    kind: 'string',
    label: 'Machine name',
    group: 'sync',
    maxLength: MAX_MACHINE_NAME,
    live: true,
    defaultValue: () => hostname().trim().slice(0, MAX_MACHINE_NAME) || 'localhost',
  },
  {
    key: 'syncEndpoint',
    envVar: 'CLAUDESCOPE_SYNC_ENDPOINT',
    kind: 'string',
    label: 'Sync endpoint',
    group: 'sync',
    maxLength: 2048,
    format: { test: isBareHttpOrigin, message: 'must be an http(s) origin, without a path, query, or credentials' },
    live: true,
    defaultValue: () => '',
  },
  {
    key: 'syncRegion',
    envVar: 'CLAUDESCOPE_SYNC_REGION',
    kind: 'string',
    label: 'Sync region',
    group: 'sync',
    maxLength: 64,
    live: true,
    defaultValue: () => 'auto',
  },
  {
    key: 'syncBucket',
    envVar: 'CLAUDESCOPE_SYNC_BUCKET',
    kind: 'string',
    label: 'Sync bucket',
    group: 'sync',
    maxLength: 63,
    format: { test: isValidBucketName, message: 'must be 3-63 lowercase letters, digits, dots, and hyphens' },
    live: true,
    defaultValue: () => '',
  },
  {
    key: 'syncAccessKeyId',
    envVar: 'CLAUDESCOPE_SYNC_ACCESS_KEY_ID',
    kind: 'string',
    label: 'Sync access key ID',
    group: 'sync',
    maxLength: 256,
    live: true,
    defaultValue: () => '',
  },
  {
    key: 'syncCaFile',
    envVar: 'CLAUDESCOPE_SYNC_CA_FILE',
    kind: 'string',
    label: 'Sync certificate file',
    group: 'sync',
    maxLength: 4096,
    format: {
      test: (v) => isAbsolute(expandHome(v)),
      message: 'must be an absolute path (a leading ~ is expanded)',
    },
    live: true,
    defaultValue: () => '',
  },
  {
    key: 'syncCompress',
    envVar: 'CLAUDESCOPE_SYNC_COMPRESS',
    kind: 'boolean',
    label: 'Compress uploads',
    group: 'sync',
    live: true,
    defaultValue: () => true,
  },
  {
    key: 'syncDownload',
    envVar: 'CLAUDESCOPE_SYNC_DOWNLOAD',
    kind: 'boolean',
    label: 'Download other machines',
    group: 'sync',
    live: true,
    defaultValue: () => false,
  },
  {
    key: 'syncPushIntervalMs',
    envVar: 'CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS',
    kind: 'number',
    label: 'Sync push interval (ms)',
    group: 'sync',
    minValue: MIN_SYNC_INTERVAL_MS,
    live: true,
    defaultValue: () => 300_000,
  },
  {
    key: 'syncPullIntervalMs',
    envVar: 'CLAUDESCOPE_SYNC_PULL_INTERVAL_MS',
    kind: 'number',
    label: 'Sync pull interval (ms)',
    group: 'sync',
    minValue: MIN_SYNC_INTERVAL_MS,
    live: true,
    defaultValue: () => 300_000,
  },
  {
    key: 'securityChecks',
    envVar: 'CLAUDESCOPE_SECURITY_CHECKS',
    kind: 'boolean',
    label: 'Check MCP server packages and skills against OSV.dev and skills.sh',
    group: 'security',
    live: true,
    defaultValue: () => false,
  },
  {
    key: 'keepDeletedSessions',
    envVar: 'CLAUDESCOPE_KEEP_DELETED_SESSIONS',
    kind: 'boolean',
    label: 'Keep sessions that an agent deletes',
    group: 'keep',
    live: true,
    defaultValue: () => false,
  },
  {
    key: 'keepMaxAgeDays',
    envVar: 'CLAUDESCOPE_KEEP_MAX_AGE_DAYS',
    kind: 'number',
    label: 'Delete kept sessions after (days, 0 = never)',
    group: 'keep',
    minValue: 1,
    unit: 'days',
    live: true,
    defaultValue: () => 0,
  },
  {
    key: 'keepMaxSizeMb',
    envVar: 'CLAUDESCOPE_KEEP_MAX_SIZE_MB',
    kind: 'number',
    label: 'Size limit for kept sessions (MB, 0 = none)',
    group: 'keep',
    minValue: 1,
    unit: 'MB',
    live: true,
    defaultValue: () => 0,
  },
] as const;

const DEFS_BY_KEY = new Map(SETTING_DEFS.map((d) => [d.key, d]));

const ABSENT = -1;

let cached: { mtime: number; data: Record<string, unknown>; broken: boolean } | null = null;
let warnedMtime: number | null = null;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return ABSENT;
  }
}

function readSettingsFile(): Record<string, unknown> {
  const mtime = mtimeOf(SETTINGS_PATH);
  if (cached && cached.mtime === mtime) return cached.data;
  let data: Record<string, unknown> = {};
  let broken = false;
  if (mtime !== ABSENT) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      broken = true;
      if (warnedMtime !== mtime) {
        warnedMtime = mtime;
        console.warn(`[settings] ${SETTINGS_PATH} is not valid JSON — using defaults`);
      }
    }
  }
  cached = { mtime, data, broken };
  return data;
}

export function isBareHttpOrigin(v: string): boolean {
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname.replace(/\/+$/, '') === ''
  );
}

function normalizedString(def: SettingDef, v: string): string | null {
  const trimmed = v.trim();
  if (trimmed === '') return null;
  if (def.maxLength !== undefined && trimmed.length > def.maxLength) return null;
  if (def.format && !def.format.test(trimmed)) return null;
  return trimmed;
}

function numberOk(def: SettingDef, n: number): boolean {
  if (def.minValue === undefined) return true;
  return n === 0 || (n >= def.minValue && n <= MAX_TIMER_MS);
}

function typeOk(def: SettingDef, v: unknown): v is SettingValue {
  if (def.kind === 'path') return typeof v === 'string';
  if (def.kind === 'string') return typeof v === 'string' && normalizedString(def, v) !== null;
  if (def.kind === 'number') return typeof v === 'number' && Number.isFinite(v) && numberOk(def, v);
  return typeof v === 'boolean';
}

export function fileValueOf(key: SettingKey): SettingValue | undefined {
  const def = DEFS_BY_KEY.get(key);
  if (!def) return undefined;
  const v = readSettingsFile()[key];
  return typeOk(def, v) ? v : undefined;
}

export interface ResolvedSetting {
  value: SettingValue;
  source: SettingSource;
}

export function resolveSetting(key: SettingKey): ResolvedSetting {
  const def = DEFS_BY_KEY.get(key);
  if (!def) throw new Error(`unknown setting: ${key}`);

  if (def.envVar) {
    const env = process.env[def.envVar];
    if (env != null) {
      if (def.kind === 'path') return { value: expandHome(env), source: 'env' };
      if (def.kind === 'string') {
        const value = normalizedString(def, env);
        if (value !== null) return { value, source: 'env' };
      } else if (def.kind === 'number') {
        const n = Number(env);
        if (Number.isFinite(n) && numberOk(def, n)) return { value: n, source: 'env' };
      } else {
        return { value: env === '1', source: 'env' };
      }
    }
  }

  const fileValue = fileValueOf(key);
  if (fileValue !== undefined) {
    let value = fileValue;
    if (def.kind === 'path') value = expandHome(fileValue as string);
    else if (def.kind === 'string') value = normalizedString(def, fileValue as string)!;
    return { value, source: 'file' };
  }

  return { value: def.defaultValue(), source: 'default' };
}

export function saveSettings(patch: Partial<Record<SettingKey, SettingValue | null>>): void {
  const raw = existsSync(SETTINGS_PATH) ? readFileSync(SETTINGS_PATH, 'utf8') : null;
  let current: Record<string, unknown> = {};
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>;
      }
    } catch {
      copyFileSync(SETTINGS_PATH, `${SETTINGS_PATH}.bak`);
      chmodSync(`${SETTINGS_PATH}.bak`, STATE_FILE_MODE);
      console.warn(`[settings] backed up corrupt ${SETTINGS_PATH} to settings.json.bak`);
    }
  }

  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete current[key];
    else if (value !== undefined) current[key] = value;
  }
  current.schemaVersion = SETTINGS_SCHEMA_VERSION;

  ensureStateDir();
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, SETTINGS_PATH);
  cached = null;
}

export interface SettingsValidation {
  errors: Record<string, string>;
  warnings: { key: string; message: string }[];
}

export function validateSettingsPatch(patch: Record<string, unknown>): SettingsValidation {
  const errors: Record<string, string> = {};
  const warnings: { key: string; message: string }[] = [];

  for (const [key, value] of Object.entries(patch)) {
    const def = DEFS_BY_KEY.get(key as SettingKey);
    if (!def) {
      errors[key] = 'unknown setting';
      continue;
    }
    if (value === null) continue;

    if (def.kind === 'path') {
      if (typeof value !== 'string' || value.trim() === '') {
        errors[key] = 'must be a non-empty path';
        continue;
      }
      const expanded = expandHome(value.trim());
      if (!isAbsolute(expanded)) {
        errors[key] = 'must be an absolute path (a leading ~ is expanded)';
        continue;
      }
      if (!existsSync(expanded)) {
        warnings.push({ key, message: 'path does not exist — this source will index nothing' });
      } else if (def.key !== 'opencodeDbPath' && !statSync(expanded).isDirectory()) {
        warnings.push({ key, message: 'path is not a directory' });
      }
    } else if (def.kind === 'string') {
      if (typeof value !== 'string' || value.trim() === '') {
        errors[key] = 'must not be empty';
        continue;
      }
      if (def.maxLength !== undefined && value.trim().length > def.maxLength) {
        errors[key] = `must be at most ${def.maxLength} characters`;
        continue;
      }
      if (def.format && !def.format.test(value.trim())) {
        errors[key] = def.format.message;
        continue;
      }
    } else if (def.kind === 'number') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors[key] = 'must be an integer';
        continue;
      }
      const min = def.minValue ?? 1000;
      if (value !== 0 && value < min) {
        errors[key] = `must be 0 (disabled) or at least ${min} ${def.unit ?? 'ms'}`;
        continue;
      }
      if (value > MAX_TIMER_MS) {
        errors[key] = def.unit ? `must be at most ${MAX_TIMER_MS} ${def.unit}` : 'must be at most 2147483647 ms (~24.8 days)';
        continue;
      }
    } else if (typeof value !== 'boolean') {
      errors[key] = 'must be true or false';
      continue;
    }

    if (def.envVar && process.env[def.envVar] != null) {
      warnings.push({
        key,
        message: `saved, but $${def.envVar} currently overrides it`,
      });
    }
  }

  return { errors, warnings };
}

function pathOf(key: SettingKey): string {
  return resolveSetting(key).value as string;
}

export function claudeProjectsDir(): string {
  return pathOf('claudeProjectsDir');
}
export function codexSessionsDir(): string {
  return pathOf('codexSessionsDir');
}
export function junieSessionsDir(): string {
  return pathOf('junieSessionsDir');
}
export function piSessionsDir(): string {
  return pathOf('piSessionsDir');
}
export function opencodeDataDir(): string {
  return pathOf('opencodeDataDir');
}
export function opencodeDbPath(): string {
  return pathOf('opencodeDbPath');
}
export function copilotSessionsDir(): string {
  return pathOf('copilotSessionsDir');
}
export function grokSessionsDir(): string {
  return pathOf('grokSessionsDir');
}
export function freehandSessionsDir(): string {
  return pathOf('freehandSessionsDir');
}
export function antigravityCliDir(): string {
  return pathOf('antigravityCliDir');
}
export function antigravityDesktopDir(): string {
  return pathOf('antigravityDir');
}
export function antigravitySourceDir(): string {
  const cli = antigravityCliDir();
  return firstExisting([cli, antigravityDesktopDir()], cli);
}

export function claudeHome(): string {
  return dirname(claudeProjectsDir());
}
export function codexHome(): string {
  return dirname(codexSessionsDir());
}
export function junieHome(): string {
  return dirname(junieSessionsDir());
}
export function copilotHome(): string {
  return dirname(copilotSessionsDir());
}
export function antigravityHome(): string {
  return dirname(antigravityCliDir());
}

export function piHome(): string {
  return dirname(piSessionsDir());
}
export function grokHome(): string {
  return dirname(grokSessionsDir());
}
export function freehandHome(): string {
  return dirname(freehandSessionsDir());
}
export function claudePluginsDir(): string {
  return join(claudeHome(), 'plugins');
}

export function opencodeConfigDir(): string {
  return pathOf('opencodeConfigDir');
}
export function sharedSkillsDirBeside(harnessHome: string): string {
  return join(dirname(harnessHome), '.agents', 'skills');
}

export function reindexIntervalMs(): number {
  return resolveSetting('reindexIntervalMs').value as number;
}

export function machineName(): string {
  return resolveSetting('machineName').value as string;
}

export function syncEndpoint(): string {
  return resolveSetting('syncEndpoint').value as string;
}
export function syncRegion(): string {
  return resolveSetting('syncRegion').value as string;
}
export function syncBucket(): string {
  return resolveSetting('syncBucket').value as string;
}
export function syncAccessKeyId(): string {
  return resolveSetting('syncAccessKeyId').value as string;
}
export function syncCaFile(): string {
  return resolveSetting('syncCaFile').value as string;
}
export function securityChecks(): boolean {
  return resolveSetting('securityChecks').value as boolean;
}

export function keepDeletedSessions(): boolean {
  return resolveSetting('keepDeletedSessions').value as boolean;
}
/** False when the setting only reads as off because settings.json cannot be read: that must not remove anything. */
export function keepingTurnedOff(): boolean {
  const { value, source } = resolveSetting('keepDeletedSessions');
  return value === false && (source === 'env' || !cached?.broken);
}
export function keepMaxAgeDays(): number {
  return resolveSetting('keepMaxAgeDays').value as number;
}
export function keepMaxSizeMb(): number {
  return resolveSetting('keepMaxSizeMb').value as number;
}

/** Changes whenever one of these settings can have changed. Reads the file's time once, as every refresh asks for it. */
export function keepSettingsState(): string {
  const env = SETTING_DEFS.filter((d) => d.group === 'keep').map((d) => process.env[d.envVar!] ?? null);
  return JSON.stringify([mtimeOf(SETTINGS_PATH), env]);
}

export function syncCompress(): boolean {
  return resolveSetting('syncCompress').value as boolean;
}
export function syncDownload(): boolean {
  return resolveSetting('syncDownload').value as boolean;
}
export function syncPushIntervalMs(): number {
  return resolveSetting('syncPushIntervalMs').value as number;
}
export function syncPullIntervalMs(): number {
  return resolveSetting('syncPullIntervalMs').value as number;
}

export function openBrowserOnStart(): boolean {
  return resolveSetting('openBrowser').value as boolean;
}

export function resetSettingsCache(): void {
  cached = null;
  warnedMtime = null;
}
