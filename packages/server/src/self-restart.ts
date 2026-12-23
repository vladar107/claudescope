import { execFile, spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { APP_VERSION, CLAUDESCOPE_HOME, STATE_FILE_MODE, autoRestartEnabled } from './config.js';
import { LOG_FILE } from './daemon.js';
import { isIndexReady, isReindexInFlight } from './data/indexing/index.js';
import {
  detectInstallMethod,
  installedPackageRoot,
  isWithinInstallRoot,
  trustedInstallRoot,
  type InstallMethod,
} from './install-method.js';

export const SELF_RESTART_MARKER = join(CLAUDESCOPE_HOME, 'self-restart.json');

export interface RestartMarker {
  target: string;
  at: string;
}

const RETRY_WINDOW_MS = 60 * 60 * 1000;

const VERSION_RE = /^\d+\.\d+\.\d+$/;

let restartInitiated = false;

let untrustedBinLogged = false;

export function resolveInstalledBin(
  pathEnv: string = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
): string | null {
  const names =
    platform === 'win32' ? ['claudescope.cmd', 'claudescope.exe', 'claudescope'] : ['claudescope'];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function readInstalledVersion(bin: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      bin,
      ['version'],
      { timeout: timeoutMs, shell: process.platform === 'win32' },
      (err, stdout) => {
        if (err) return resolve(null);
        const v = stdout.trim();
        resolve(VERSION_RE.test(v) ? v : null);
      },
    );
  });
}

export function vetInstalledBin(
  bin: string,
  packageRoot: string,
  method: InstallMethod,
  realpath: (p: string) => string = realpathSync,
): { real: string; root: string | null; trusted: boolean } | null {
  let real: string;
  try {
    real = realpath(bin);
  } catch {
    return null;
  }
  const root = trustedInstallRoot(packageRoot, method);
  return { real, root, trusted: root !== null && isWithinInstallRoot(real, root) };
}

export function readMarker(): RestartMarker | null {
  if (!existsSync(SELF_RESTART_MARKER)) return null;
  try {
    return JSON.parse(readFileSync(SELF_RESTART_MARKER, 'utf8')) as RestartMarker;
  } catch {
    return null;
  }
}

export function shouldSelfRestart(
  installed: string,
  running: string,
  marker: RestartMarker | null,
  now: number,
): boolean {
  if (!VERSION_RE.test(installed)) return false;
  if (installed === running) return false;
  if (marker && marker.target === installed) {
    const at = Date.parse(marker.at);
    if (Number.isFinite(at) && now - at < RETRY_WINDOW_MS) return false;
  }
  return true;
}

export async function maybeSelfRestart(log: (msg: string) => void): Promise<void> {
  if (APP_VERSION === '0.0.0-dev' || !autoRestartEnabled()) return;
  if (restartInitiated) return;
  if (isReindexInFlight() || !isIndexReady()) return;

  const bin = resolveInstalledBin();
  if (!bin) return;
  const vetted = vetInstalledBin(bin, installedPackageRoot(), detectInstallMethod());
  if (!vetted) return;
  if (!vetted.trusted) {
    if (!untrustedBinLogged) {
      untrustedBinLogged = true;
      log(
        `installed claudescope at ${vetted.real} is outside this install's root ` +
          `(${vetted.root ?? 'unknown layout'}); not restarting into it`,
      );
    }
    return;
  }
  const installed = await readInstalledVersion(bin);
  if (!installed) return;
  if (!shouldSelfRestart(installed, APP_VERSION, readMarker(), Date.now())) return;

  if (isReindexInFlight() || !isIndexReady()) return;

  writeFileSync(
    SELF_RESTART_MARKER,
    JSON.stringify({ target: installed, at: new Date().toISOString() }, null, 2),
    { mode: STATE_FILE_MODE },
  );
  log(
    `installed claudescope is v${installed}, this daemon is v${APP_VERSION} — ` +
      'restarting into the new version',
  );
  try {
    const logFd = openSync(LOG_FILE, 'a');
    const child = spawn(bin, ['restart', '--no-open'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
      shell: process.platform === 'win32',
    });
    child.on('error', (err) => {
      log(`self-restart hand-off failed to spawn: ${err.message}`);
      restartInitiated = false;
    });
    child.unref();
    restartInitiated = true;
  } catch (err) {
    log(`self-restart hand-off failed: ${err instanceof Error ? err.message : String(err)}`);
    restartInitiated = false;
  }
}
