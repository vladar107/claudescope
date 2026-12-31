import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, MCP_SERVER, MCP_TOOL, SKILL, sourceDir, type SignalFixtures } from './shared.js';

const step = (stepIndex: number, source: string, type: string, extra: Record<string, unknown> = {}) => ({
  step_index: stepIndex, source, type, status: 'DONE', created_at: at(stepIndex), ...extra,
});

async function conversation(conv: string, steps: unknown[]): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('ANTIGRAVITY_CLI_DIR'), 'brain', conv, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');
  writeFileSync(file, jsonl(steps));
  const { parseAntigravitySession, toCanonicalRows } = await import('../../src/connectors/antigravity/normalize.js');
  return toCanonicalRows(parseAntigravitySession(file)!, file);
}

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

export interface AntigravityMcpCall {
  server: string;
  tool: string;
  args?: Record<string, unknown>;
  error?: string;
}

export const antigravityMcpSession = (conv: string, calls: AntigravityMcpCall[]): Promise<CanonicalRow[]> =>
  conversation(conv, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nsearch the docs\n</USER_REQUEST>' }),
    ...(calls.length > 0 ? [step(1, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Searching.',
      tool_calls: calls.map((c) => ({ name: 'call_mcp_tool', args: { Arguments: c.args ?? {}, ServerName: c.server, ToolName: c.tool } })),
    })] : []),
    ...calls.map((c, i) => step(2 + i, 'MODEL', 'GENERIC', c.error ? { status: 'ERROR', error: c.error, content: '' } : { content: 'ok' })),
  ]);

export const antigravityFixtures: SignalFixtures = {
  toolError: () =>
    conversation('55555555-5555-5555-5555-555555555555', [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nbuild it\n</USER_REQUEST>' }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', {
        content: 'Building.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build', toolAction: 'Run', toolSummary: 'Run' } }],
      }),
      step(2, 'MODEL', 'GENERIC', { status: 'ERROR', content: '', error: 'exit status 1: sh: vitest: command not found' }),
    ]),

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

  subagentSpawn: () => antigravitySubagentSession('77777777-7777-7777-7777-777777777777', [AGENT]),

  mcpCall: () => antigravityMcpSession('88888888-8888-8888-8888-888888888888', [{ server: MCP_SERVER, tool: MCP_TOOL, args: { q: 'x' } }]),
};
