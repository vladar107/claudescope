/**
 * User-editable runtime settings, persisted to `~/.claudescope/settings.json`.
 *
 * Precedence per key, computed at every call: **env var > settings.json >
 * default**. Env vars keep winning so scripted overrides and the existing test
 * harness (env set before import) behave exactly as before; the file is the
 * layer the web UI writes. The file read is mtime-cached (same idiom as
 * `loadPricing`), so hand edits are picked up on the next call without a
 * restart, and getters stay cheap enough to call once per discovery pass or
 * API request.
 *
 * Layering: `config.ts` (frozen infra consts) ← this module ← connectors /
 * indexer / routes / CLI. Nothing here writes outside CLAUDESCOPE_HOME.
 */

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

/** The user-editable settings file (lives with the rest of the app state). */
export const SETTINGS_PATH = join(CLAUDESCOPE_HOME, 'settings.json');

/** The longest machine name, local (the setting) or a mirror's `machine.json`. */
export const MAX_MACHINE_NAME = 64;

/** The shortest sync interval other than 0, so a push can't eat the bucket's write budget. */
export const MIN_SYNC_INTERVAL_MS = 60_000;

/** Node clamps a `setInterval` delay above this to 1 ms. */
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
  | 'syncDownload'
  | 'syncPushIntervalMs'
  | 'syncPullIntervalMs';

export interface SettingDef {
  key: SettingKey;
  /** Env var that overrides this setting; null = no env layer (openBrowser —
   *  its OPEN_BROWSER var is the internal launcher contract, always pinned by
   *  the daemon spawner, so reading it here would misreport user intent). */
  envVar: string | null;
  kind: 'path' | 'number' | 'boolean' | 'string';
  label: string;
  group: 'sources' | 'indexing' | 'startup' | 'sync';
  /** String kind only: the longest accepted value, after trimming. */
  maxLength?: number;
  /**
   * Number kind only: the smallest accepted value other than 0 (disabled);
   * validation falls back to 1000 without it. When set, an env or file value
   * outside `0 | [minValue, MAX_TIMER_MS]` is ignored like an unparsable one,
   * so a consumer never receives it.
   */
  minValue?: number;
  /**
   * String kind only: a format the value must meet. A failing env or file
   * value is ignored like an over-long one, so a consumer never receives it.
   */
  format?: { test: (v: string) => boolean; message: string };
  /** Connector fed by this dir (sources only), for UI labeling. */
  connectorId?: string;
  /** False → the change takes effect on the next `claudescope start`. */
  live: boolean;
  /** Lazy so derived defaults (opencodeDbPath) track their base setting live. */
  defaultValue: () => SettingValue;
}

/**
 * Single source of truth driving resolution, validation, and the settings API.
 * Defaults are copied VERBATIM from the former config.ts consts — including
 * opencode's XDG_DATA_HOME fallback chain — so the const→getter migration
 * cannot silently change a default.
 */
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
    // Derives from the EFFECTIVE data dir, so editing opencodeDataDir moves
    // the default DB path along with it.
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
    // FreeHand itself honours FREEHAND_HOME, so its default follows it too.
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
    live: false, // consumed by the CLI at the next `claudescope start`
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
    // A hostname can exceed the limit (or, in a container, be empty).
    defaultValue: () => hostname().trim().slice(0, MAX_MACHINE_NAME) || 'localhost',
  },
  // The empty defaults below mean "not set": a string setting never resolves
  // to '' from env or file, so only the default can be empty.
  {
    key: 'syncEndpoint',
    envVar: 'CLAUDESCOPE_SYNC_ENDPOINT',
    kind: 'string',
    label: 'Sync endpoint',
    group: 'sync',
    maxLength: 2048,
    // The rule S3Client's constructor enforces, checked here so a pasted
    // bucket URL is refused at save time instead of failing every sync run.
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
] as const;

const DEFS_BY_KEY = new Map(SETTING_DEFS.map((d) => [d.key, d]));

// ---------------------------------------------------------------------------
// File layer (mtime-cached read, atomic write)
// ---------------------------------------------------------------------------

/** Sentinel mtime for a file that does not exist. */
const ABSENT = -1;

let cached: { mtime: number; data: Record<string, unknown> } | null = null;
/** mtime we last warned about, so a corrupt file logs once, not per call. */
let warnedMtime: number | null = null;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return ABSENT;
  }
}

/** Raw parsed settings.json (mtime-cached). Corrupt/missing → `{}`. */
function readSettingsFile(): Record<string, unknown> {
  const mtime = mtimeOf(SETTINGS_PATH);
  if (cached && cached.mtime === mtime) return cached.data;
  let data: Record<string, unknown> = {};
  if (mtime !== ABSENT) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      if (warnedMtime !== mtime) {
        warnedMtime = mtime;
        console.warn(`[settings] ${SETTINGS_PATH} is not valid JSON — using defaults`);
      }
    }
  }
  cached = { mtime, data };
  return data;
}

/** Whether `v` is a bare http(s) origin (a trailing slash allowed), as an S3 endpoint must be. */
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

/** A string setting's value trimmed, or null when empty, over `maxLength`, or failing `format`. */
function normalizedString(def: SettingDef, v: string): string | null {
  const trimmed = v.trim();
  if (trimmed === '') return null;
  if (def.maxLength !== undefined && trimmed.length > def.maxLength) return null;
  if (def.format && !def.format.test(trimmed)) return null;
  return trimmed;
}

/** Whether a finite number is usable for the setting (see `SettingDef.minValue`). */
function numberOk(def: SettingDef, n: number): boolean {
  if (def.minValue === undefined) return true;
  return n === 0 || (n >= def.minValue && n <= MAX_TIMER_MS);
}

/** Whether a raw file value has the right JS type for the setting's kind. */
function typeOk(def: SettingDef, v: unknown): v is SettingValue {
  if (def.kind === 'path') return typeof v === 'string';
  if (def.kind === 'string') return typeof v === 'string' && normalizedString(def, v) !== null;
  if (def.kind === 'number') return typeof v === 'number' && Number.isFinite(v) && numberOk(def, v);
  return typeof v === 'boolean';
}

/** The raw saved value for a key (unexpanded, for display), if present and valid. */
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

/** Resolve a setting through env > file > default, computed per call. */
export function resolveSetting(key: SettingKey): ResolvedSetting {
  const def = DEFS_BY_KEY.get(key);
  if (!def) throw new Error(`unknown setting: ${key}`);

  if (def.envVar) {
    const env = process.env[def.envVar];
    if (env != null) {
      if (def.kind === 'path') return { value: expandHome(env), source: 'env' };
      if (def.kind === 'string') {
        // An invalid value is ignored, like an unparsable number below.
        const value = normalizedString(def, env);
        if (value !== null) return { value, source: 'env' };
      } else if (def.kind === 'number') {
        const n = Number(env);
        // An unparsable number env var is ignored (validate at the boundary,
        // fall through to the file/default) rather than poisoning the value.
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

/**
 * Persist a patch to settings.json. `null` clears a key back to its default;
 * unknown keys already in the file are preserved (forward compatibility).
 * Fully synchronous, so concurrent callers in this single-threaded process
 * can never interleave a read-modify-write; last full call wins. Atomic on
 * disk via tmp + rename (idiom of `reconcilePricingConfig`).
 */
export function saveSettings(patch: Partial<Record<SettingKey, SettingValue | null>>): void {
  // Never silently destroy a hand-edited file we could not parse: keep a copy.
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

  // Self-sufficient: don't depend on boot-time init having run.
  ensureStateDir();
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, SETTINGS_PATH);
  cached = null; // next read re-stats; rename bumps mtime but be explicit
}

// ---------------------------------------------------------------------------
// Validation (used by PUT /api/settings)
// ---------------------------------------------------------------------------

export interface SettingsValidation {
  /** Per-field hard errors; non-empty → reject the whole patch. */
  errors: Record<string, string>;
  /** Advisory only — the save proceeds (e.g. directory doesn't exist yet). */
  warnings: { key: string; message: string }[];
}

/** Validate a raw PUT patch. Type errors hard-fail; existence soft-warns. */
export function validateSettingsPatch(patch: Record<string, unknown>): SettingsValidation {
  const errors: Record<string, string> = {};
  const warnings: { key: string; message: string }[] = [];

  for (const [key, value] of Object.entries(patch)) {
    const def = DEFS_BY_KEY.get(key as SettingKey);
    if (!def) {
      errors[key] = 'unknown setting';
      continue;
    }
    if (value === null) continue; // clear back to default — always valid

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
      // A source dir may legitimately not exist yet (agent not installed) —
      // warn, don't fail. opencodeDbPath points at a file, not a directory.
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
        errors[key] = `must be 0 (disabled) or at least ${min} ms`;
        continue;
      }
      // Node clamps setInterval delays over 2^31-1 to 1ms — a "basically
      // never" value would become a busy loop. Reject instead.
      if (value > MAX_TIMER_MS) {
        errors[key] = 'must be at most 2147483647 ms (~24.8 days)';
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

// ---------------------------------------------------------------------------
// Effective-value getters (what connectors / the indexer / the CLI consume)
// ---------------------------------------------------------------------------

function pathOf(key: SettingKey): string {
  return resolveSetting(key).value as string;
}

/** READ-ONLY source of Claude Code session data. */
export function claudeProjectsDir(): string {
  return pathOf('claudeProjectsDir');
}
/** READ-ONLY source of OpenAI Codex CLI sessions. */
export function codexSessionsDir(): string {
  return pathOf('codexSessionsDir');
}
/** READ-ONLY source of JetBrains Junie sessions. */
export function junieSessionsDir(): string {
  return pathOf('junieSessionsDir');
}
/** READ-ONLY source of pi sessions. */
export function piSessionsDir(): string {
  return pathOf('piSessionsDir');
}
/** READ-ONLY opencode data dir (holds the SQLite DB). */
export function opencodeDataDir(): string {
  return pathOf('opencodeDataDir');
}
/** READ-ONLY opencode SQLite database file. */
export function opencodeDbPath(): string {
  return pathOf('opencodeDbPath');
}
/** READ-ONLY source of GitHub Copilot CLI sessions. */
export function copilotSessionsDir(): string {
  return pathOf('copilotSessionsDir');
}
/** READ-ONLY source of xAI Grok CLI sessions. */
export function grokSessionsDir(): string {
  return pathOf('grokSessionsDir');
}
/** READ-ONLY source of FreeHand sessions. */
export function freehandSessionsDir(): string {
  return pathOf('freehandSessionsDir');
}
/** READ-ONLY Antigravity CLI appDataDir. */
export function antigravityCliDir(): string {
  return pathOf('antigravityCliDir');
}
/** READ-ONLY Antigravity desktop appDataDir. */
export function antigravityDesktopDir(): string {
  return pathOf('antigravityDir');
}
/**
 * The Antigravity source dir reported to `/api/sources` — the first surface
 * that exists (CLI or desktop), resolved per call.
 */
export function antigravitySourceDir(): string {
  const cli = antigravityCliDir();
  return firstExisting([cli, antigravityDesktopDir()], cli);
}

/**
 * READ-ONLY agent home directories — parents of the session dirs above, where
 * each agent keeps its memory. Derived from the effective dirs so env AND
 * settings.json overrides carry through. The app MUST NEVER write here.
 */
export function claudeHome(): string {
  return dirname(claudeProjectsDir());
}
export function codexHome(): string {
  return dirname(codexSessionsDir());
}
export function junieHome(): string {
  return dirname(junieSessionsDir());
}
/** `~/.copilot` — holds the global `copilot-instructions.md` memory file. */
export function copilotHome(): string {
  return dirname(copilotSessionsDir());
}
/** `~/.gemini` — shared Gemini/Antigravity home, parent of the appDataDirs. */
export function antigravityHome(): string {
  return dirname(antigravityCliDir());
}

/** `~/.pi/agent` — pi's home, parent of its sessions dir. */
export function piHome(): string {
  return dirname(piSessionsDir());
}
/** `~/.grok` — Grok's home, parent of its sessions dir. */
export function grokHome(): string {
  return dirname(grokSessionsDir());
}
/** `~/.freehand` — FreeHand's home, parent of its sessions dir. */
export function freehandHome(): string {
  return dirname(freehandSessionsDir());
}
/** `~/.claude/plugins` — Claude Code's plugin manifest and cache. */
export function claudePluginsDir(): string {
  return join(claudeHome(), 'plugins');
}

/** READ-ONLY opencode config dir (`~/.config/opencode`) — holds its own `skills/`. */
export function opencodeConfigDir(): string {
  return pathOf('opencodeConfigDir');
}
/**
 * The cross-agent `~/.agents/skills` dir, located BESIDE a harness home
 * (`~/.codex` → `~/.agents/skills`) rather than from `homedir()`, so it
 * follows the configured harness path and needs no setting of its own.
 */
export function sharedSkillsDirBeside(harnessHome: string): string {
  return join(dirname(harnessHome), '.agents', 'skills');
}

/** Auto-reindex interval in ms (0 = disabled). */
export function reindexIntervalMs(): number {
  return resolveSetting('reindexIntervalMs').value as number;
}

/** This machine's display name, shown beside its sessions on other machines. */
export function machineName(): string {
  return resolveSetting('machineName').value as string;
}

/** S3 endpoint of the sync bucket; '' when not set. */
export function syncEndpoint(): string {
  return resolveSetting('syncEndpoint').value as string;
}
/** S3 signing region of the sync bucket (R2 uses `auto`). */
export function syncRegion(): string {
  return resolveSetting('syncRegion').value as string;
}
/** Name of the sync bucket; '' when not set. */
export function syncBucket(): string {
  return resolveSetting('syncBucket').value as string;
}
/** S3 access key id for the sync bucket; '' when not set. The secret lives in `sync/config.ts`. */
export function syncAccessKeyId(): string {
  return resolveSetting('syncAccessKeyId').value as string;
}
/** Whether other machines' transcripts are pulled into the mirror. */
export function syncDownload(): boolean {
  return resolveSetting('syncDownload').value as boolean;
}
/** Sync push interval in ms: 0 (disabled) or at least {@link MIN_SYNC_INTERVAL_MS}. */
export function syncPushIntervalMs(): number {
  return resolveSetting('syncPushIntervalMs').value as number;
}
/** Sync pull interval in ms: 0 (disabled) or at least {@link MIN_SYNC_INTERVAL_MS}. */
export function syncPullIntervalMs(): number {
  return resolveSetting('syncPullIntervalMs').value as number;
}

/** Whether `claudescope start` should open the browser (CLI-consumed). */
export function openBrowserOnStart(): boolean {
  return resolveSetting('openBrowser').value as boolean;
}

/** Test seam: drop the mtime cache so a rewritten file is re-read immediately. */
export function resetSettingsCache(): void {
  cached = null;
  warnedMtime = null;
}
