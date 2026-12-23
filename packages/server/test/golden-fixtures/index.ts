import { readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorRoot, writeMirrorMachine } from '../mirror-fixture.js';
import { writeAntigravity } from './antigravity.js';
import { writeClaudeCode, writeRemoteClaudeCode } from './claude-code.js';
import { writeCodex } from './codex.js';
import { writeCopilot } from './copilot.js';
import { writeFreehand } from './freehand.js';
import { writeGrok } from './grok.js';
import { writeHome } from './home.js';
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

// Our own rates, not the shipped file: a price change must not touch the goldens.
const PRICING = {
  providers: { ollama: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, lmstudio: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } },
  models: {
    '<synthetic>': { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    'claude-opus-4-8': {
      input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5, contextWindow: 200_000,
      fast: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1, cacheWrite1h: 20 },
    },
    'gpt-5.4': { input: 2.5, output: 15, cacheWrite: 0, cacheRead: 0.25, contextWindow: 400_000, fast: { input: 5, output: 30, cacheWrite: 0, cacheRead: 0.5 } },
    'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheWrite: 0, cacheRead: 0.075 },
    'gpt-5-mini': { input: 0.25, output: 2, cacheWrite: 0, cacheRead: 0.025 },
    'grok-4.5': { input: 3, output: 15, cacheWrite: 0, cacheRead: 0.75 },
  },
  families: {
    haiku: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1, contextWindow: 200_000 },
    sonnet: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
    gemini: { input: 2, output: 12, cacheWrite: 0, cacheRead: 0.2, contextWindow: 1_000_000 },
  },
  default: { input: 4, output: 16, cacheWrite: 5, cacheRead: 0.4 },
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
  put(join(state, 'pricing.json'), PRICING);
  put(join(state, 'machine.json'), { id: LOCAL_MACHINE, installNonce: 'golden', createdAt: '2026-06-01T00:00:00.000Z' });
  put(join(state, 'project-map.json'), { version: 1, links: [{ machineId: REMOTE_MACHINE, remoteCwd: '/srv/acme-copy', localCwd: ACME }] });
  const mirror = join(state, 'mirror');
  writeMirrorMachine(mirror, REMOTE_MACHINE, JSON.stringify({ id: REMOTE_MACHINE, name: 'laptop', home: '/home/ann' }));
  writeRemoteClaudeCode(mirrorRoot(mirror, REMOTE_MACHINE, 'claude-code'));
  writeHome();
  writeAgents();
}
