import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, SKILL, sourceDir, type SignalFixtures } from './shared.js';

type Ev = (type: string, data: unknown) => Record<string, unknown>;

/** One `events.jsonl` built from `events(ev)`; `ev` numbers and times each event. */
async function session(name: string, events: (ev: Ev) => unknown[]): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('COPILOT_SESSIONS_DIR'), name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  let n = 0;
  const ev: Ev = (type, data) => ({ type, data, id: `e${n++}`, timestamp: at(n), parentId: null });
  writeFileSync(file, jsonl(events(ev)));
  const { parseCopilotSession, toCanonicalRows } = await import('../../src/connectors/copilot/normalize.js');
  return toCanonicalRows(parseCopilotSession(file)!, file);
}

export const copilotFixtures: SignalFixtures = {
  /** A `tool.execution_complete` with `success: false`. */
  toolError: () =>
    session('error', (ev) => [
      ev('session.start', { sessionId: 'copilot-fail-1', context: { cwd: '/tmp/errproj', branch: 'main' } }),
      ev('session.model_change', { newModel: 'gpt-5-mini' }),
      ev('user.message', { content: 'build it' }),
      ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: 'Building.', toolRequests: [
        { toolCallId: 'call-bash', name: 'bash', arguments: { command: 'npm run build' } },
      ] }),
      ev('tool.execution_start', { toolCallId: 'call-bash', toolName: 'bash', arguments: { command: 'npm run build' } }),
      ev('tool.execution_complete', { toolCallId: 'call-bash', success: false, result: { content: 'sh: vitest: command not found' } }),
    ]),

  /** Loads a skill by viewing its SKILL.md — an ordinary `view` call names it. */
  skillLoad: () =>
    session('skill', (ev) => [
      ev('session.start', { sessionId: 'copilot-skill-1', context: { cwd: '/tmp/skillproj', branch: 'main' } }),
      ev('session.model_change', { newModel: 'gpt-5-mini' }),
      ev('user.message', { content: 'what time is it' }),
      ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: 'Checking.', toolRequests: [
        { toolCallId: 'call-view', name: 'view', arguments: { path: `/root/.copilot/skills/${SKILL}/SKILL.md` } },
      ] }),
      ev('tool.execution_start', { toolCallId: 'call-view', toolName: 'view', arguments: { path: `/root/.copilot/skills/${SKILL}/SKILL.md` } }),
      ev('tool.execution_complete', { toolCallId: 'call-view', success: true, result: { content: '# now' } }),
    ]),
  skillLoadShape: 'file-read',

  /** A `task` call becomes `Task` only for a linked run; `subagent.started` names the agent. */
  subagentSpawn: () =>
    session('sub', (ev) => {
      const sub = (e: Record<string, unknown>) => ({ ...e, agentId: 'call-task' });
      return [
        ev('session.start', { sessionId: 'copilot-sub-1', context: { cwd: '/tmp/subproj', branch: 'main' } }),
        ev('session.model_change', { newModel: 'gpt-5-mini' }),
        ev('user.message', { content: 'map the caves' }),
        ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: 'Delegating.', toolRequests: [
          { toolCallId: 'call-task', name: 'task', arguments: { description: 'Map the caves', prompt: 'Map the caves.' } },
        ] }),
        sub(ev('subagent.started', { toolCallId: 'call-task', agentName: AGENT, agentDisplayName: 'Scout', model: 'gpt-5-mini' })),
        sub(ev('assistant.message', { model: 'gpt-5-mini', content: 'Mapped.' })),
        sub(ev('subagent.completed', { toolCallId: 'call-task', agentName: AGENT })),
        ev('tool.execution_complete', { toolCallId: 'call-task', success: true, result: { content: 'Mapped.' } }),
      ];
    }),
};
