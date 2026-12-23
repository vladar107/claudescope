import { join } from 'node:path';
import { ACME, clock, envDir, putLines } from './shared.js';

const at = clock('2026-07-09T14:00:00.000Z');
const ms = (sec: number): number => Date.parse(at(sec));

const a2ux = (sec: number, agentEvent: Record<string, unknown>) => ({
  kind: 'SessionA2uxEvent',
  event: { state: 'IN_PROGRESS', agentEvent },
  timestampMs: ms(sec),
});
const usage = (sec: number, model: string, input: number, output: number, read = 0, write = 0) =>
  a2ux(sec, {
    kind: 'LlmResponseMetadataEvent',
    modelUsage: [{ model, inputTokens: input, outputTokens: output, cacheInputTokens: read, cacheCreateTokens: write, time: 0 }],
  });
const terminal = (sec: number, stepId: string, extra: Record<string, unknown>) =>
  a2ux(sec, { kind: 'TerminalBlockUpdatedEvent', stepId, ...extra });

export function writeJunie(): void {
  const root = envDir('JUNIE_SESSIONS_DIR');
  putLines(join(root, 'index.jsonl'), [
    { sessionId: 'session-260709-main', createdAt: ms(0), updatedAt: ms(60), projectDir: ACME, taskName: 'Format the code' },
  ]);

  putLines(join(root, 'session-260709-main', 'events.jsonl'), [
    { kind: 'UserPromptEvent', prompt: 'format the code and tell me the time' },
    { kind: 'SendToAgentEvent' },
    usage(2, 'claude-haiku-4-5-20251001', 1000, 100, 200, 50),
    a2ux(3, { kind: 'ToolBlockUpdatedEvent', stepId: 's1', status: 'COMPLETED', text: 'Read skill', details: 'now', toolType: 'Skill', skillName: 'now', skillPath: '/root/.junie/skills/now/SKILL.md' }),
    terminal(4, 's2', { status: 'IN_PROGRESS', command: 'npm run format' }),
    terminal(6, 's2', { status: 'COMPLETED', details: 'Exit code 1\nsh: prettier: command not found' }),
    // Junie delegates through the terminal, so this must not become a subagent.
    terminal(7, 's3', { status: 'COMPLETED', command: 'junie --agent scout "Map the caves."', details: 'mapped' }),
    a2ux(8, { kind: 'ViewFilesBlockUpdatedEvent', stepId: 's4', status: 'COMPLETED', text: 'Opened files', files: [{ relativePath: 'app.ts' }] }),
    a2ux(9, {
      kind: 'FileChangesBlockUpdatedEvent', stepId: 's5', status: 'COMPLETED',
      changes: [
        { beforeRelativePath: 'app.ts', afterRelativePath: 'app.ts', beforeContent: { text: 'a' }, afterContent: { text: 'b\nc' } },
        { afterRelativePath: 'format.ts', afterContent: { text: 'new\nfile' } },
      ],
    }),
    usage(10, 'claude-sonnet-4-6', 500, 60),
    a2ux(12, { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', cancelled: false, result: 'Formatted by hand; it is 14:00.', changes: [] }),
    a2ux(13, { kind: 'AgentTaskNameUpdatedEvent', name: 'Format the code by hand' }),
    { kind: 'UserPromptEvent', prompt: 'thanks' },
    usage(20, 'claude-haiku-4-5-20251001', 300, 10),
    a2ux(21, { kind: 'ResultBlockUpdatedEvent', stepId: 'r2', cancelled: false, result: 'You are welcome.', changes: [] }),
  ]);

  // Not in index.jsonl: no cwd, title or created time.
  putLines(join(root, 'session-260709-unlisted', 'events.jsonl'), [
    a2ux(120, { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', cancelled: false, result: 'No directory was recorded.', changes: [] }),
  ]);
}
