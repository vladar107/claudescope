import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { AGENT, MCP_SERVER, MCP_TOOL, SKILL, sourceDir, type SignalFixtures } from './shared.js';

/** One session whose single assistant message holds one `tool` part. */
async function session(
  id: string,
  directory: string,
  title: string,
  tool: Record<string, unknown>,
): Promise<CanonicalRow[]> {
  const { toCanonicalRows } = await import('../../src/connectors/opencode/normalize.js');
  return toCanonicalRows(
    {
      id,
      directory,
      title,
      parentId: null,
      rootId: id,
      messages: [
        { id: 'a1', data: JSON.stringify({ role: 'assistant', modelID: 'gpt-5.4-mini-fast', providerID: 'openai', time: { created: 2000 } }) },
      ],
      partsByMessage: new Map([['a1', [JSON.stringify({ type: 'tool', ...tool })]]]),
    },
    `${join(sourceDir('OPENCODE_DATA_DIR'), 'opencode.db')}#${id}`,
  );
}

/** One `task` part with these spawn inputs. */
export const opencodeSubagentSession = (id: string, input: Record<string, unknown>): Promise<CanonicalRow[]> =>
  session(id, '/tmp/subproj', 'Spawn a subagent', {
    tool: 'task', callID: 'call_t',
    state: { status: 'completed', input: { description: 'Map the caves', prompt: 'Map the caves.', ...input }, output: 'mapped' },
  });

export const opencodeFixtures: SignalFixtures = {
  /** A `tool` part whose state reports `status: 'error'`. */
  toolError: () =>
    session('ses_fail1', '/tmp/errproj', 'Failing build', {
      tool: 'bash', callID: 'call_b',
      state: { status: 'error', input: { command: 'npm run build' }, error: 'exit 1', output: 'sh: vitest: command not found' },
    }),

  /** Its native `skill` tool (`{ name }`) is the load. */
  skillLoad: () =>
    session('ses_skill1', '/tmp/skillproj', 'Use a skill', {
      tool: 'skill', callID: 'call_s',
      state: { status: 'completed', input: { name: SKILL }, output: '# now' },
    }),
  skillLoadShape: 'native-call',

  /** Its `task` tool → `Task`, `subagent_type` naming the agent. */
  subagentSpawn: () => opencodeSubagentSession('ses_sub1', { subagent_type: AGENT }),

  /** An MCP tool is named `<server>_<tool>`, the server reduced to `[A-Za-z0-9_-]`. */
  mcpCall: () =>
    session('ses_mcp1', '/tmp/mcpproj', 'Call an MCP tool', {
      tool: `${MCP_SERVER.replace('.', '_')}_${MCP_TOOL}`, callID: 'call_m',
      state: { status: 'completed', input: { q: 'x' }, output: 'found' },
    }),
};
