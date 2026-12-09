import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, SKILL, sourceDir, type SignalFixtures } from './shared.js';

const step = (stepIndex: number, source: string, type: string, extra: Record<string, unknown> = {}) => ({
  step_index: stepIndex, source, type, status: 'DONE', created_at: at(stepIndex), ...extra,
});

/** One CLI conversation's `transcript_full.jsonl` of these steps. */
async function conversation(conv: string, steps: unknown[]): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('ANTIGRAVITY_CLI_DIR'), 'brain', conv, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');
  writeFileSync(file, jsonl(steps));
  const { parseAntigravitySession, toCanonicalRows } = await import('../../src/connectors/antigravity/normalize.js');
  return toCanonicalRows(parseAntigravitySession(file), file);
}

/**
 * `invoke_subagent` fans `Subagents[]` out to one `Task` per entry, `TypeName` the type.
 * `flat` writes the CLI shape instead: one call per subagent with flat `{Prompt, TypeName}` args.
 */
export const antigravitySubagentSession = (conv: string, typeNames: string[], flat = false): Promise<CanonicalRow[]> =>
  conversation(conv, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nmap the caves\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Delegating.',
      tool_calls: flat
        ? typeNames.map((t) => ({ name: 'invoke_subagent', args: { Prompt: `Map the caves as ${t}.`, Role: 'Explorer', TypeName: t } }))
        : [{ name: 'invoke_subagent', args: {
          Subagents: typeNames.map((t) => ({ Prompt: `Map the caves as ${t}.`, Role: 'Explorer', TypeName: t, Workspace: 'inherit' })),
          toolAction: 'Invoke', toolSummary: 'Invoke',
        } }],
    }),
  ]);

export const antigravityFixtures: SignalFixtures = {
  /** A CLI `GENERIC` result reporting status `ERROR`. */
  toolError: () =>
    conversation('55555555-5555-5555-5555-555555555555', [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nbuild it\n</USER_REQUEST>' }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', {
        content: 'Building.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build', toolAction: 'Run', toolSummary: 'Run' } }],
      }),
      step(2, 'MODEL', 'GENERIC', { status: 'ERROR', content: '', error: 'exit status 1: sh: vitest: command not found' }),
    ]),

  /** Loads a skill by viewing its SKILL.md — the `view_file` call names it. */
  skillLoad: () =>
    conversation('66666666-6666-6666-6666-666666666666', [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nwhat time is it\n</USER_REQUEST>' }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', {
        content: 'Reading the skill.',
        tool_calls: [{ name: 'view_file', args: { AbsolutePath: `/root/.gemini/antigravity/skills/${SKILL}/SKILL.md`, toolAction: 'View', toolSummary: 'View' } }],
      }),
      step(2, 'MODEL', 'VIEW_FILE', { content: '# now' }),
    ]),
  skillLoadShape: 'file-read',

  /** One `invoke_subagent` fanning out to a single subagent. */
  subagentSpawn: () => antigravitySubagentSession('77777777-7777-7777-7777-777777777777', [AGENT]),
};
