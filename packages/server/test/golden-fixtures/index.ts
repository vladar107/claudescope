import { readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorRoot, writeMirrorMachine } from '../mirror-fixture.js';
import { writeAntigravity } from './antigravity.js';
import { writeClaudeCode, writeRemoteClaudeCode } from './claude-code.js';
import { writeCodex } from './codex.js';
import { writeCopilot } from './copilot.js';
import { writeFreehand } from './freehand.js';
import { writeGrok } from './grok.js';
import { writeJunie } from './junie.js';
import { writeOpencode } from './opencode.js';
import { writePi } from './pi.js';
import { ACME, envDir, LOCAL_MACHINE, put, REMOTE_MACHINE, sandboxHome } from './shared.js';

export const AGENT_FIXTURES: Record<string, () => void> = {
  'claude-code': writeClaudeCode,
  codex: writeCodex,
  junie: writeJunie,
  pi: writePi,
  opencode: writeOpencode,
  copilot: writeCopilot,
  antigravity: writeAntigravity,
  grok: writeGrok,
  freehand: writeFreehand,
};

const FILE_TIME = Date.parse('2026-06-20T12:00:00.000Z') / 1000;

function freezeTimes(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) freezeTimes(path);
    else utimesSync(path, FILE_TIME, FILE_TIME);
  }
  utimesSync(dir, FILE_TIME, FILE_TIME);
}

// Loaded before any src module: HOME decides what counts as the user's home.
export function sandboxUser(): void {
  process.env.HOME = sandboxHome();
  process.env.USERPROFILE = sandboxHome();
  const own = Object.keys(process.env).filter((name) => /^(CLAUDESCOPE|XDG)_/.test(name) && name !== 'CLAUDESCOPE_HOME');
  for (const name of [...own, 'PORT', 'DUCKDB_PATH', 'PRICING_PATH', 'FETCHED_PRICING_PATH']) delete process.env[name];
  process.env.CLAUDESCOPE_MACHINE_NAME = 'golden-desk';
}

export function writeAgents(): void {
  for (const write of Object.values(AGENT_FIXTURES)) write();
  freezeTimes(sandboxHome());
}

export function writeWorld(): void {
  const state = envDir('CLAUDESCOPE_HOME');
  put(join(state, 'machine.json'), { id: LOCAL_MACHINE, installNonce: 'golden', createdAt: '2026-06-01T00:00:00.000Z' });
  put(join(state, 'project-map.json'), { version: 1, links: [{ machineId: REMOTE_MACHINE, remoteCwd: '/srv/acme-copy', localCwd: ACME }] });
  const mirror = join(state, 'mirror');
  writeMirrorMachine(mirror, REMOTE_MACHINE, JSON.stringify({ id: REMOTE_MACHINE, name: 'laptop', home: '/home/ann' }));
  writeRemoteClaudeCode(mirrorRoot(mirror, REMOTE_MACHINE, 'claude-code'));
  writeAgents();
}
