import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_VERSION, CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from './config.js';

export const PKG = '@vladar107/claudescope';
const UPDATE_CHECK_FILE = join(CLAUDESCOPE_HOME, 'update-check.json');
const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;

export function isNewer(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) > (pb[i] ?? 0)) return true;
    if ((pa[i] ?? 0) < (pb[i] ?? 0)) return false;
  }
  return false;
}

export async function getLatestVersion(force: boolean): Promise<string | null> {
  const now = Date.now();
  if (!force && existsSync(UPDATE_CHECK_FILE)) {
    try {
      const cached = JSON.parse(readFileSync(UPDATE_CHECK_FILE, 'utf8')) as {
        lastCheck: number;
        latest: string;
      };
      if (now - cached.lastCheck < UPDATE_CHECK_TTL_MS) return cached.latest;
    } catch {}
  }
  const url = `https://registry.npmjs.org/${PKG.replaceAll('/', '%2f')}/latest`;
  const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) return null;
  const json = (await res.json()) as { version?: string };
  if (!json.version) return null;
  ensureStateDir();
  writeFileSync(UPDATE_CHECK_FILE, JSON.stringify({ lastCheck: now, latest: json.version }), {
    mode: STATE_FILE_MODE,
  });
  return json.version;
}

let cachedLatest: string | null = null;

export function updateAvailable(): string | null {
  return cachedLatest && isNewer(cachedLatest, APP_VERSION) ? cachedLatest : null;
}

export function getCachedLatest(): string | null {
  return cachedLatest;
}

export async function refreshLatestVersion(force = false): Promise<boolean> {
  try {
    const latest = await getLatestVersion(force);
    if (latest === null) return false;
    cachedLatest = latest;
    return true;
  } catch {
    return false;
  }
}
