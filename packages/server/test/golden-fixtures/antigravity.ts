import { join } from 'node:path';
import { writeSummaries } from '../antigravity-summaries-fixture.js';
import { ACME, clock, envDir, putLines, type Clock } from './shared.js';

type Row = Record<string, unknown>;

const conv = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;

function stepper(at: Clock) {
  let i = 0;
  return (source: string, type: string, extra: Row): Row => ({ step_index: i, source, type, status: 'DONE', created_at: at(i++), ...extra });
}
const request = (text: string): string => `<USER_REQUEST>\n${text}\n</USER_REQUEST>`;

function transcript(root: string, id: string, steps: Row[]): void {
  putLines(join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), steps);
}

export function writeAntigravity(): void {
  const cli = envDir('ANTIGRAVITY_CLI_DIR');
  putLines(join(cli, 'history.jsonl'), [{ display: 'x', timestamp: 1, workspace: ACME, conversationId: conv(1) }]);

  const s = stepper(clock('2026-07-17T09:00:00.000Z'));
  const model = 'gemini-3-pro';
  transcript(cli, conv(1), [
    s('USER_EXPLICIT', 'USER_INPUT', { content: `${request('add a map')}\nModel Selection changed from A to Gemini 2.5 Flash. ok` }),
    s('MODEL', 'PLANNER_RESPONSE', {
      content: 'Building.', thinking: 'try a build first', model, input_tokens: 800, cache_read_tokens: 200, output_tokens: 90,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'make' } },
        { name: 'read_file', args: { Path: '/root/.gemini/config/skills/now/SKILL.md', StartLine: 1, EndLine: 9 } },
        { name: 'write_file', args: { Path: `${ACME}/map.ts`, Content: 'one\ntwo' } },
        { name: 'edit_file', args: { Path: `${ACME}/app.ts`, Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd\ne' }] } },
        { name: 'write_file', args: { Path: `${ACME}/failed.ts`, Content: 'x' } },
      ],
    }),
    s('MODEL', 'GENERIC', { status: 'ERROR', content: '', error: 'exit status 127: sh: make: command not found' }),
    s('MODEL', 'GENERIC', { content: '# now' }),
    s('MODEL', 'GENERIC', { content: 'written' }),
    s('MODEL', 'GENERIC', { content: 'edited' }),
    s('MODEL', 'GENERIC', { content: 'disk full', error: { code: 28 } }),
    s('SYSTEM', 'CHECKPOINT', { content: '{{ CHECKPOINT 1 }} truncated' }),
    s('SYSTEM', 'CHECKPOINT', { content: '# Resuming from a compaction\n<summary>A map was added.</summary>', input_tokens: 40_000, cache_read_tokens: 2_000 }),
    s('MODEL', 'PLANNER_RESPONSE', {
      content: '', model, input_tokens: 300, cache_read_tokens: 900, output_tokens: 40,
      tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'Map the caves.', Role: 'Explorer', TypeName: 'scout' } }],
    }),
    s('MODEL', 'GENERIC', { content: `Created the following subagent\n${JSON.stringify({ conversationId: conv(2) })}` }),
    s('MODEL', 'PLANNER_RESPONSE', { content: 'The map is in.', model, input_tokens: 100, cache_read_tokens: 1_100, output_tokens: 10 }),
  ]);

  const c = stepper(clock('2026-07-17T09:00:10.500Z'));
  transcript(cli, conv(2), [
    c('SYSTEM', 'SYSTEM_MESSAGE', { content: `<SYSTEM_MESSAGE>sender=${conv(1)} content=Map the caves.</SYSTEM_MESSAGE>` }),
    c('MODEL', 'PLANNER_RESPONSE', { content: 'One cave.', model: 'gemini-3-flash', input_tokens: 60, output_tokens: 6 }),
  ]);

  // The desktop app: typed results, no tokens, folder and title only in its database. A `file://` URI depends on the platform.
  const d = stepper(clock('2026-07-18T09:00:00.000Z'));
  transcript(envDir('ANTIGRAVITY_DIR'), conv(3), [
    d('USER_EXPLICIT', 'USER_INPUT', { content: request('where is the config') }),
    d('MODEL', 'PLANNER_RESPONSE', {
      content: 'Looking.',
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: `${ACME}/config.ts` } }, { name: 'list_dir', args: { DirectoryPath: ACME } }],
    }),
    d('MODEL', 'VIEW_FILE', { content: 'export {}' }),
    d('MODEL', 'LIST_DIRECTORY', { content: 'config.ts' }),
    d('MODEL', 'VIEW_FILE', { content: 'File Path: `file:///golden/acme/orphan.ts`\nx' }),
  ]);
  writeSummaries(envDir('ANTIGRAVITY_DIR'), [{ id: conv(3), title: 'Find the config', project: 'outside-of-project' }]);
}
