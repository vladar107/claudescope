/**
 * The signal fixtures of every connector whose canonical rows come from a
 * TypeScript normalizer (Claude Code's are derived in SQL). A new connector
 * adds its module beside this one and an entry here; the signal rule tests
 * fail until it does.
 */

import { antigravityFixtures } from './antigravity.js';
import { codexFixtures } from './codex.js';
import { copilotFixtures } from './copilot.js';
import { freehandFixtures } from './freehand.js';
import { grokFixtures } from './grok.js';
import { junieFixtures } from './junie.js';
import { opencodeFixtures } from './opencode.js';
import { piFixtures } from './pi.js';
import type { SignalFixtures } from './shared.js';

export { AGENT, MCP_SERVER, MCP_TOOL, SKILL } from './shared.js';

export const SIGNAL_FIXTURES: Record<string, SignalFixtures> = {
  codex: codexFixtures,
  pi: piFixtures,
  opencode: opencodeFixtures,
  copilot: copilotFixtures,
  junie: junieFixtures,
  antigravity: antigravityFixtures,
  grok: grokFixtures,
  freehand: freehandFixtures,
};
