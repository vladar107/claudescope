#!/usr/bin/env node

import { spawnSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const serverEntry = join(repoRoot, 'packages', 'server', 'dist', 'index.js');
const webIndex = join(repoRoot, 'packages', 'web', 'dist', 'index.html');

if (!existsSync(serverEntry) || !existsSync(webIndex)) {
  console.log('› Building the app (first run)…');
  const build = spawnSync(npm, ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
  if (build.status !== 0) {
    console.error('✗ Build failed. See output above.');
    process.exit(build.status ?? 1);
  }
}

const child = spawn(process.execPath, [serverEntry], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, OPEN_BROWSER: process.env.OPEN_BROWSER ?? '1' },
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
child.on('exit', (code) => process.exit(code ?? 0));
