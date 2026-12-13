import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PKG } from './update-check.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export type InstallMethod = 'brew' | 'nix' | 'npm';

export function installedPackageRoot(): string {
  try {
    return realpathSync(__dirname);
  } catch {
    return __dirname;
  }
}

export function detectInstallMethod(): InstallMethod {
  const p = installedPackageRoot();
  if (p.includes('/nix/store/')) return 'nix';
  if (/[\\/]Cellar[\\/]claudescope[\\/]/.test(p)) return 'brew';
  return 'npm';
}

export function trustedInstallRoot(packageRoot: string, method: InstallMethod): string | null {
  if (method === 'nix') return '/nix/store/';
  if (method === 'brew') {
    const cellar = /^.*?[\\/]Cellar[\\/]claudescope[\\/]/.exec(packageRoot);
    return cellar ? cellar[0] : null;
  }
  let sep = -1;
  for (const m of packageRoot.matchAll(/[\\/]node_modules(?=[\\/]|$)/g)) sep = m.index;
  return sep < 0 ? null : packageRoot.slice(0, sep + 1);
}

export function isWithinInstallRoot(
  realBinPath: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    return realBinPath.toLowerCase().startsWith(root.toLowerCase());
  }
  return realBinPath.startsWith(root);
}

export function updateCommandFor(method: InstallMethod): string {
  switch (method) {
    case 'brew':
      return 'brew upgrade vladar107/tap/claudescope';
    case 'nix':
      return 'nix profile upgrade claudescope';
    default:
      return `npm install -g ${PKG}@latest`;
  }
}
