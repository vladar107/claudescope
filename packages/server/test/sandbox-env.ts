/**
 * Vitest `setupFiles` entry: runs before every test file and points every agent
 * source and the app state dir into a throwaway per-file home dir, laid out
 * like a real one, so no test can read a real agent home or write
 * `~/.claudescope`. A test sets only the variables its fixtures use.
 *
 * Imports nothing from `src`: `config.ts` reads the env at import, and a test
 * file must still be able to override a variable before it imports the server.
 */

import { afterAll } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Every `sources` env var in `SETTING_DEFS`, at its default path under the
 * home dir (`sandbox-env.test.ts` enforces the coverage). A new connector adds
 * its source dirs here, and nowhere else in the suite.
 */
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

/** Source settings whose default follows a sandboxed one, so they stay unset. */
export const DERIVED_SOURCE_ENV = ['OPENCODE_DB_PATH'];

// Resolved, so a path the app canonicalises (macOS `/var` → `/private/var`)
// compares equal to the one the test wrote.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-sandbox-')));

for (const [name, path] of Object.entries(SANDBOXED_SOURCE_ENV)) process.env[name] = join(home, path);
for (const name of DERIVED_SOURCE_ENV) delete process.env[name];
process.env.CLAUDESCOPE_HOME = join(home, '.claudescope');
process.env.REINDEX_INTERVAL_MS = '0';

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
