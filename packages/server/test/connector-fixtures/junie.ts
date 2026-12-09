import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { jsonl } from '../helpers.js';
import { AGENT, SKILL, sourceDir, type SignalFixtures } from './shared.js';

const a2ux = (agentEvent: unknown, sec: number) => ({
  kind: 'SessionA2uxEvent',
  event: { state: 'IN_PROGRESS', agentEvent },
  timestampMs: Date.UTC(2026, 7, 1, 9, 0, sec),
});

/** One session: its `index.jsonl` entry, then a prompt followed by these agent events. */
async function session(
  sessionId: string,
  projectDir: string,
  taskName: string,
  prompt: string,
  agentEvents: unknown[],
): Promise<CanonicalRow[]> {
  const root = sourceDir('JUNIE_SESSIONS_DIR');
  const dir = join(root, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(root, 'index.jsonl'),
    jsonl([{ sessionId, createdAt: Date.UTC(2026, 7, 1, 9, 0, 0), updatedAt: Date.UTC(2026, 7, 1, 9, 0, 9), projectDir, taskName }]),
  );
  const file = join(dir, 'events.jsonl');
  writeFileSync(file, jsonl([{ kind: 'UserPromptEvent', prompt }, { kind: 'SendToAgentEvent' }, ...agentEvents]));
  const { parseSession, toCanonicalRows } = await import('../../src/connectors/junie/normalize.js');
  return toCanonicalRows(parseSession(file)!, file);
}

export const junieFixtures: SignalFixtures = {
  /** A terminal step whose details read like a failure — no error signal. */
  toolError: () =>
    session('session-260801-090000-err', '/tmp/errproj', 'Build it', 'build it', [
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'IN_PROGRESS', command: 'npm run build' }, 2),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'COMPLETED', details: 'sh: vitest: command not found' }, 3),
      a2ux({ kind: 'ResultBlockUpdatedEvent', stepId: 'step-R', cancelled: false, result: 'the build failed', changes: [] }, 4),
    ]),

  /** A `toolType: 'Skill'` ToolBlockUpdatedEvent carries the skill structurally. */
  skillLoad: () =>
    session('session-260801-090000-skill', '/tmp/skillproj', 'Use a skill', 'what time is it', [
      a2ux({ kind: 'ToolBlockUpdatedEvent', stepId: 'step-S', status: 'COMPLETED', text: 'Read skill', details: SKILL, toolType: 'Skill', skillName: SKILL, skillPath: `/root/.junie/skills/${SKILL}/SKILL.md` }, 1),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'IN_PROGRESS', command: 'date' }, 2),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'COMPLETED', details: 'Sat Aug  1 09:00:00 UTC 2026' }, 3),
      a2ux({ kind: 'ResultBlockUpdatedEvent', stepId: 'step-R', cancelled: false, result: 'it is 09:00', changes: [] }, 4),
    ]),
  skillLoadShape: 'native-call',

  /**
   * Delegation is a plain `junie …` terminal command — its `spawn_subagent`
   * never reaches events.jsonl, so nothing may name an agent.
   */
  subagentSpawn: () =>
    session('session-260801-090000-subagent', '/tmp/subproj', 'Delegate', 'map the caves', [
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'IN_PROGRESS', command: `junie --agent ${AGENT} "Map the caves."` }, 1),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 'step-A', status: 'COMPLETED', details: 'mapped' }, 2),
      a2ux({ kind: 'ResultBlockUpdatedEvent', stepId: 'step-R', cancelled: false, result: 'mapped', changes: [] }, 3),
    ]),
};
