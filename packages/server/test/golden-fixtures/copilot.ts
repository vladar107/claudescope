import { join } from 'node:path';
import { ACME, BETA, clock, envDir, PNG_BASE64, put, putLines } from './shared.js';
import { writeFileSync } from 'node:fs';

type Row = Record<string, unknown>;

export function writeCopilot(): void {
  const root = envDir('COPILOT_SESSIONS_DIR');
  const at = clock('2026-07-13T08:00:00.000Z');
  let n = 0;
  const ev = (type: string, data: Row, agentId?: string): Row => ({
    type, data, id: `e${n}`, timestamp: at(n++), parentId: null, ...(agentId ? { agentId } : {}),
  });
  const ask = (toolCallId: string, name: string, args: Row, extra: Row = {}): Row => ({ toolCallId, name, arguments: args, ...extra });
  const done = (toolCallId: string, success: boolean, content: string, agentId?: string): Row =>
    ev('tool.execution_complete', { toolCallId, success, result: { content } }, agentId);

  const main = join(root, 'copilot-main');
  putLines(join(main, 'events.jsonl'), [
    ev('session.start', { sessionId: 'copilot-main', context: { cwd: ACME, branch: 'main' } }),
    ev('session.model_change', { newModel: 'gpt-5-mini' }),
    ev('user.message', { content: 'fix the header [📷 header.png]', attachments: [{ type: 'file', displayName: 'header.png' }] }),
    ev('assistant.message', { messageId: 'm1', content: 'Fixing the header.', reasoningOpaque: 'sealed', toolRequests: [
      ask('cp1', 'edit', { path: `${ACME}/header.ts`, old_str: 'old', new_str: 'new\nline' }),
      ask('cp2', 'create', { path: `${ACME}/denied.ts`, content: 'x' }),
      ask('cp3', 'bash', { command: 'yarn test', description: 'Test' }),
      ask('cp4', 'view', { path: '/root/.copilot/skills/now/SKILL.md' }),
      ask('cp5', 'docs-search', { q: 'header' }, { mcpServerName: 'Team Docs', mcpToolName: 'search' }),
    ] }),
    done('cp1', true, 'Edited'),
    ev('permission.completed', { toolCallId: 'cp2', result: { kind: 'denied-interactively-by-user' } }),
    done('cp3', false, 'sh: yarn: command not found'),
    done('cp4', true, '# now'),
    ev('tool.execution_start', { toolCallId: 'cp5', toolName: 'docs-search', mcpServerName: 'Team Docs', mcpConfigServerName: 'team.docs', mcpToolName: 'search' }),
    done('cp5', true, 'found'),
    ev('assistant.message', { messageId: 'm2', model: 'gpt-5.4', content: 'Delegating.', toolRequests: [ask('cp6', 'task', { description: 'Map the caves', prompt: 'Map the caves.' })] }),
    ev('subagent.started', { toolCallId: 'cp6', agentName: 'scout', model: 'gpt-5-mini' }, 'cp6'),
    ev('assistant.message', { content: 'Looking.', toolRequests: [ask('cp7', 'bash', { command: 'ls' })] }, 'cp6'),
    done('cp7', true, 'cave.md', 'cp6'),
    ev('subagent.completed', { toolCallId: 'cp6', agentName: 'scout' }, 'cp6'),
    done('cp6', true, 'One cave.'),
    ev('session.context_changed', { reason: 'compaction' }),
    ev('session.context_changed', { reason: 'cwd' }),
    ev('assistant.message', { messageId: 'm3', content: 'Header fixed.' }),
    ev('session.shutdown', { tokenDetails: { input: { tokenCount: 5000 }, output: { tokenCount: 400 }, cache_read: { tokenCount: 20_000 }, cache_write: { tokenCount: 300 } } }),
  ]);
  put(join(main, 'workspace.yaml'), `id: copilot-main\ncwd: ${ACME}\nbranch: main\nname: "Fix the header"\n`);
  writeFileSync(put(join(main, 'files', 'header.png'), ''), Buffer.from(PNG_BASE64, 'base64'));

  // Crashed: no shutdown, so no usage. The cwd comes from workspace.yaml.
  const crashAt = clock('2026-07-13T12:00:00.000Z');
  const crash = join(root, 'copilot-crash');
  putLines(join(crash, 'events.jsonl'), [
    { type: 'user.message', data: { content: 'delete the table' }, id: 'x0', timestamp: crashAt(0) },
    { type: 'assistant.message', data: { model: 'gpt-5-mini', content: '', toolRequests: [ask('cq1', 'bash', { command: 'drop' }), ask('cq2', 'bash', { command: 'drop --now' })] }, id: 'x1', timestamp: crashAt(3) },
    { type: 'permission.requested', data: { requestId: 'r1', permissionRequest: { toolCallId: 'cq1' } }, id: 'x2', timestamp: crashAt(4) },
    { type: 'permission.completed', data: { requestId: 'r1', result: { kind: 'denied-interactively-by-user' } }, id: 'x3', timestamp: crashAt(5) },
    { type: 'permission.completed', data: { toolCallId: 'cq2', result: { kind: 'denied-interactively-by-user' } }, id: 'x4', timestamp: crashAt(6) },
  ]);
  put(join(crash, 'workspace.yaml'), `id: copilot-crash\ncwd: ${BETA}\n`);
}
