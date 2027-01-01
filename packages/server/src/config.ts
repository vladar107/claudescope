import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PricingConfig } from '@claudescope/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function firstExisting(candidates: string[], fallback: string): string {
  return candidates.find((p) => existsSync(p)) ?? fallback;
}

const DEFAULT_PORT = 4317;

function resolvePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.warn(
      `[config] ignoring PORT='${raw}' — expected an integer between 1 and 65535; ` +
        `using ${DEFAULT_PORT}`,
    );
    return DEFAULT_PORT;
  }
  return n;
}

export const PORT = resolvePort(process.env.PORT);

export function resolveIntervalMs(name: string, raw: string | undefined, dflt: number): number {
  if (raw === undefined) return dflt;
  // Number('') would silently disable the timer.
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (n === 0) return 0;
  if (!Number.isInteger(n) || n < 1000) {
    console.warn(
      `[config] ignoring ${name}='${raw}' — expected 0 (disabled) or an integer ≥ 1000 ms; ` +
        `using ${dflt}`,
    );
    return dflt;
  }
  return n;
}

export const PACKAGE_ROOT = join(__dirname, '..');

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export const OPEN_BROWSER = process.env.OPEN_BROWSER === '1';

export const CLAUDESCOPE_HOME = expandHome(
  process.env.CLAUDESCOPE_HOME ?? join(homedir(), '.claudescope'),
);

export const DUCKDB_PATH = process.env.DUCKDB_PATH ?? join(CLAUDESCOPE_HOME, 'index.duckdb');

export const MACHINE_IDENTITY_PATH = join(CLAUDESCOPE_HOME, 'machine.json');

export const PROJECT_MAP_PATH = join(CLAUDESCOPE_HOME, 'project-map.json');

export const MIRROR_DIR = join(CLAUDESCOPE_HOME, 'mirror');

export const MIRRORS_DIR = join(CLAUDESCOPE_HOME, 'mirrors');

export const KEPT_DIR = join(CLAUDESCOPE_HOME, 'kept');

export const DEFAULT_DUCKDB_EXTENSION_DIR = join(CLAUDESCOPE_HOME, 'duckdb-extensions');
export const DUCKDB_EXTENSION_DIR = process.env.DUCKDB_EXTENSION_DIR ?? DEFAULT_DUCKDB_EXTENSION_DIR;

export const DEFAULT_PRICING_PATH = firstExisting(
  [join(__dirname, 'pricing.default.json'), join(PACKAGE_ROOT, 'pricing.json')],
  join(PACKAGE_ROOT, 'pricing.json'),
);

export const PRICING_PATH = process.env.PRICING_PATH ?? join(CLAUDESCOPE_HOME, 'pricing.json');

export const FETCHED_PRICING_PATH =
  process.env.FETCHED_PRICING_PATH ?? join(CLAUDESCOPE_HOME, 'pricing.fetched.json');

export const LITELLM_PRICING_URL =
  process.env.LITELLM_PRICING_URL ??
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

export const PRICING_REFRESH_INTERVAL_MS = resolveIntervalMs(
  'PRICING_REFRESH_INTERVAL_MS',
  process.env.PRICING_REFRESH_INTERVAL_MS,
  24 * 60 * 60 * 1000,
);

export const SECURITY_CHECKS_PATH =
  process.env.SECURITY_CHECKS_PATH ?? join(CLAUDESCOPE_HOME, 'security-checks.json');

export const SKILL_AUDITS_PATH =
  process.env.SKILL_AUDITS_PATH ?? join(CLAUDESCOPE_HOME, 'skill-audits.json');

export const SKILLS_SH_API_URL = process.env.SKILLS_SH_API_URL ?? 'https://skills.sh';

export const GITHUB_API_URL = process.env.GITHUB_API_URL ?? 'https://api.github.com';

export const OSV_API_URL = process.env.OSV_API_URL ?? 'https://api.osv.dev';

export const SECURITY_CHECK_INTERVAL_MS = resolveIntervalMs(
  'SECURITY_CHECK_INTERVAL_MS',
  process.env.SECURITY_CHECK_INTERVAL_MS,
  60 * 60 * 1000,
);

export const SELF_RESTART_INTERVAL_MS = resolveIntervalMs(
  'SELF_RESTART_INTERVAL_MS',
  process.env.SELF_RESTART_INTERVAL_MS,
  5 * 60 * 1000,
);

export function autoRestartEnabled(): boolean {
  return process.env.CLAUDESCOPE_AUTO_RESTART !== '0';
}

export const WEB_DIST_DIR =
  process.env.WEB_DIST_DIR ??
  firstExisting(
    [join(__dirname, 'web'), join(PACKAGE_ROOT, '..', 'web', 'dist')],
    join(PACKAGE_ROOT, '..', 'web', 'dist'),
  );

declare const __CLAUDESCOPE_VERSION__: string | undefined;
export const APP_VERSION =
  typeof __CLAUDESCOPE_VERSION__ !== 'undefined' ? __CLAUDESCOPE_VERSION__ : '0.0.0-dev';

export const PRICING_SCHEMA_VERSION = 5;

export function reconcilePricingConfig(
  userPath: string = PRICING_PATH,
  defaultPath: string = DEFAULT_PRICING_PATH,
): void {
  if (!existsSync(userPath)) {
    if (existsSync(defaultPath)) {
      copyFileSync(defaultPath, userPath);
      chmodSync(userPath, STATE_FILE_MODE);
    }
    return;
  }
  if (!existsSync(defaultPath)) return;

  let user: PricingConfig;
  let shipped: PricingConfig;
  try {
    user = JSON.parse(readFileSync(userPath, 'utf8')) as PricingConfig;
    shipped = JSON.parse(readFileSync(defaultPath, 'utf8')) as PricingConfig;
  } catch {
    console.warn(`[pricing] could not read ${userPath} for reconciliation; leaving it untouched`);
    return;
  }

  const userV = typeof user.schemaVersion === 'number' ? user.schemaVersion : 0;
  const shippedV =
    typeof shipped.schemaVersion === 'number' ? shipped.schemaVersion : PRICING_SCHEMA_VERSION;
  if (userV >= shippedV) return;

  copyFileSync(userPath, `${userPath}.bak`);
  chmodSync(`${userPath}.bak`, STATE_FILE_MODE);
  const merged: PricingConfig = {
    schemaVersion: shippedV,
    models: { ...shipped.models, ...user.models },
    families: { ...(shipped.families ?? {}), ...(user.families ?? {}) },
    providers: { ...(shipped.providers ?? {}), ...(user.providers ?? {}) },
    default: user.default ?? shipped.default,
  };
  const tmp = `${userPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, userPath);
  console.warn(
    `[pricing] migrated ${userPath} schema v${userV} → v${shippedV}; ` +
      `your edits were preserved and the previous file backed up to ${userPath}.bak`,
  );
}

export const STATE_FILE_MODE = 0o600;

export const STATE_DIR_MODE = 0o700;

export function ensureStateDir(dir: string = CLAUDESCOPE_HOME): void {
  mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
  try {
    // mkdirSync leaves existing permissions unchanged.
    if ((statSync(dir).mode & 0o777) !== STATE_DIR_MODE) chmodSync(dir, STATE_DIR_MODE);
  } catch {}
}

export function initStateDir(): void {
  ensureStateDir();
  reconcilePricingConfig();
}
