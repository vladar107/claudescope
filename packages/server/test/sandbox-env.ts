import { afterAll } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SANDBOXED_SOURCE_ENV: Record<string, string> = {
  CLAUDE_PROJECTS_DIR: '.claude/projects',
  CODEX_SESSIONS_DIR: '.codex/sessions',
  JUNIE_SESSIONS_DIR: '.junie/sessions',
  PI_SESSIONS_DIR: '.pi/agent/sessions',
  OPENCODE_DATA_DIR: '.local/share/opencode',
  OPENCODE_CONFIG_DIR: '.config/opencode',
  COPILOT_SESSIONS_DIR: '.copilot/session-state',
  GROK_SESSIONS_DIR: '.grok/sessions',
  FREEHAND_SESSIONS_DIR: '.freehand/sessions',
  ANTIGRAVITY_CLI_DIR: '.gemini/antigravity-cli',
  ANTIGRAVITY_DIR: '.gemini/antigravity',
};

export const DERIVED_SOURCE_ENV = ['OPENCODE_DB_PATH'];

const home = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-sandbox-')));

for (const [name, path] of Object.entries(SANDBOXED_SOURCE_ENV)) process.env[name] = join(home, path);
for (const name of DERIVED_SOURCE_ENV) delete process.env[name];
process.env.CLAUDESCOPE_HOME = join(home, '.claudescope');
process.env.REINDEX_INTERVAL_MS = '0';

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
