import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { bashCall, modelCall, writeFreehandSession } from '../freehand-fixture.js';
import { AGENT, MCP_SERVER, MCP_TOOL, SKILL, sourceDir, type SignalFixtures } from './shared.js';

/** One session whose single turn runs one bash `command`, printing `output`. */
export async function bashSession(
  id: string,
  prompt: string,
  command: string,
  output: string,
  exitCode?: number,
): Promise<CanonicalRow[]> {
  const sessionsDir = sourceDir('FREEHAND_SESSIONS_DIR');
  const file = writeFreehandSession(
    sessionsDir,
    id,
    [
      { ts: 1785574801, turn: 0, kind: 'user', text: prompt, images: 0 },
      modelCall(2, 1),
      ...bashCall(3, 1, command, { sessionsDir, id, file: 't001_c1.txt', exitCode }),
    ],
    { outputs: { 't001_c1.txt': `$ ${command}\n${output}` } },
  );
  const { parseFreehandSession, toCanonicalRows } = await import('../../src/connectors/freehand/normalize.js');
  return toCanonicalRows(parseFreehandSession(file)!, file);
}

export const freehandFixtures: SignalFixtures = {
  /** A bash `tool_result` with a non-zero exit code. */
  toolError: () =>
    bashSession('20260801-090000-fail01', 'build it', 'npm run build', 'sh: vitest: command not found\n', 127),

  /** The model reads the skill's SKILL.md with a bash command. */
  skillLoad: () =>
    bashSession('20260801-090000-skill1', 'what time is it', `cat ~/.freehand/skills/${SKILL}/SKILL.md`, `---\nname: ${SKILL}\n---\n`),
  skillLoadShape: 'file-read',

  /** Delegation is a plain `freehand -p` shell command — nothing to name. */
  subagentSpawn: () =>
    bashSession('20260801-090000-sub001', 'map the caves', `freehand -p "Map the caves as the ${AGENT}."`, 'The caves are mapped.\n'),

  /** FreeHand's only tool is bash: the server is reached with `freehand mcp call`. */
  mcpCall: () =>
    bashSession('20260801-090000-mcp001', 'search the docs', `freehand mcp call ${MCP_SERVER} ${MCP_TOOL} '{"q": "x"}'`, 'found\n'),
};
