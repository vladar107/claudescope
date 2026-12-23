import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';
import { ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-codex-'));
const codexDir = join(work, 'codex');

process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const pathlessBootstrap = [
  '# AGENTS.md instructions',
  '<INSTRUCTIONS>',
  'Follow the repository guide.',
  '</INSTRUCTIONS>',
  '<environment_context>',
  '  <cwd>/tmp/codexproj</cwd>',
  '</environment_context>',
].join('\n');
const execApplyPatch = (patch: string, direct = false): string =>
  direct
    ? `text(await tools.apply_patch(${JSON.stringify(patch)}));`
    : `const patch = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(patch));`;

function writeRollout(): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-01T10-00-00-019db3da-f840-7142-a548-5bd30f5fe572.jsonl');
  const nestedPatch = '*** Begin Patch\n*** Add File: /tmp/codexproj/wrapped.md\n+wrapped\n*** Update File: /tmp/codexproj/wrapped.ts\n@@\n-old wrapped\n+new wrapped\n*** End Patch';
  const directNestedPatch = '*** Begin Patch\n*** Update File: /tmp/codexproj/direct-wrapped.ts\n@@\n-before\n+after\n*** End Patch';
  const rejectedNestedPatch = '*** Begin Patch\n*** Update File: /tmp/codexproj/rejected-wrapped.ts\n@@\n-before\n+after\n*** End Patch';
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-sess-1', cwd: '/tmp/codexproj', cli_version: '0.122.0', model_provider: 'openai', git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4', cwd: '/tmp/codexproj' } },
      { type: 'response_item', timestamp: ts(1), payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system instructions' }] } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: '<image name=[Image #1] path="/var/tmp/codex-clipboard-xyz.png">' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANS' },
        { type: 'input_text', text: `${pathlessBootstrap}\nfind the needle in this codex haystack` },
      ] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'reasoning', summary: [], content: null, encrypted_content: 'enc-abc' } },
      { type: 'response_item', timestamp: ts(4), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls -la"}', call_id: 'call_1' } },
      { type: 'response_item', timestamp: ts(5), payload: { type: 'function_call_output', call_id: 'call_1', output: 'file.txt\n' } },
      { type: 'response_item', timestamp: ts(6), payload: { type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","echo hi there"]}', call_id: 'call_2' } },
      { type: 'response_item', timestamp: ts(7), payload: { type: 'function_call_output', call_id: 'call_2', output: 'hi there\n' } },
      { type: 'response_item', timestamp: ts(8), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"cat src/Foo.cs"}', call_id: 'call_3' } },
      { type: 'response_item', timestamp: ts(9), payload: { type: 'function_call_output', call_id: 'call_3', output: 'Chunk ID: a894d2\nWall time: 0.0000 seconds\nProcess exited with code 0\nOriginal token count: 84\nOutput:\nusing System;\n\npublic class Foo { }\n' } },
      { type: 'response_item', timestamp: ts(10), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls', call_id: 'call_4' } },
      { type: 'response_item', timestamp: ts(11), payload: { type: 'function_call_output', call_id: 'call_4', output: 'oops\n' } },
      { type: 'response_item', timestamp: ts(12), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'found it' }] } },
      { type: 'event_msg', timestamp: ts(13), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 50, total_tokens: 1300 } }, rate_limits: {} } },
      { type: 'response_item', timestamp: ts(14), payload: { type: 'tool_search_call', call_id: 'call_ts1', status: 'completed', arguments: { query: 'spawn subagent', limit: 8 } } },
      { type: 'response_item', timestamp: ts(15), payload: { type: 'tool_search_output', call_id: 'call_ts1', status: 'completed', tools: [{ type: 'namespace', name: 'multi_agent_v1' }] } },
      { type: 'response_item', timestamp: ts(16), payload: { type: 'function_call', name: 'spawn_agent', arguments: '{"agent_type":"explorer","message":"Scan the repo for issues.\\nReport back concisely."}', call_id: 'call_spawn1' } },
      { type: 'response_item', timestamp: ts(17), payload: { type: 'function_call_output', call_id: 'call_spawn1', output: '{"agent_id":"019f2222-aaaa-7bbb-8ccc-000000000001","nickname":"Linnaeus"}' } },
      { type: 'response_item', timestamp: ts(18), payload: { type: 'function_call', name: 'wait_agent', arguments: '{"targets":["019f2222-aaaa-7bbb-8ccc-000000000001"]}', call_id: 'call_wait1' } },
      { type: 'response_item', timestamp: ts(19), payload: { type: 'function_call_output', call_id: 'call_wait1', output: '{"status":{"019f2222-aaaa-7bbb-8ccc-000000000001":{"completed":"done"}}}' } },
      { type: 'response_item', timestamp: ts(20), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_ap1', input: '*** Begin Patch\n*** Add File: /tmp/codexproj/notes.md\n+hello\n+world\n*** Update File: /tmp/codexproj/src/app.ts\n@@\n context line\n-old value\n+new value\n*** End Patch' } },
      { type: 'response_item', timestamp: ts(21), payload: { type: 'custom_tool_call_output', call_id: 'call_ap1', output: 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nSuccess. Updated the following files:\nA /tmp/codexproj/notes.md\nM /tmp/codexproj/src/app.ts' } },
      { type: 'response_item', timestamp: ts(22), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_ap2', input: '*** Begin Patch\n*** Update File: /tmp/codexproj/single.ts\n@@\n-a\n+b\n*** End Patch' } },
      { type: 'response_item', timestamp: ts(23), payload: { type: 'custom_tool_call_output', call_id: 'call_ap2', output: [
        { type: 'input_text', text: 'Exit code: 0\nWall time: 0.0 seconds\nOutput:\n' },
        { type: 'input_text', text: 'Success. Updated the following files:\nM /tmp/codexproj/single.ts' },
      ] } },
      { type: 'response_item', timestamp: ts(24), payload: { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex docs' } } },
      { type: 'response_item', timestamp: ts(25), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_ap3', input: '*** Begin Patch\n*** Update File: /tmp/codexproj/missing.ts\n@@\n-x\n+y\n*** Update File: /tmp/codexproj/other.ts\n@@\n-p\n+q\n*** End Patch' } },
      { type: 'response_item', timestamp: ts(26), payload: { type: 'custom_tool_call_output', call_id: 'call_ap3', output: [
        { type: 'input_text', text: 'Exit code: 1\nWall time: 0.0 seconds\nOutput:\n' },
        { type: 'input_text', text: 'apply_patch: /tmp/codexproj/missing.ts: No such file or directory' },
      ] } },
      { type: 'response_item', timestamp: ts(27), payload: { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: '{"agent_type":"context_explorer","fork_turns":"all","message":"encrypted-task-payload","task_name":"locate_analytics_range"}', call_id: 'call_spawn2' } },
      { type: 'response_item', timestamp: ts(28), payload: { type: 'function_call_output', call_id: 'call_spawn2', output: '{"task_name":"/root/locate_analytics_range"}' } },
      { type: 'response_item', timestamp: ts(29), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_current', input: 'const result = await tools.exec_command({ cmd: "pwd" }); text(result.output);' } },
      { type: 'response_item', timestamp: ts(30), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_current', output: [
        { type: 'input_text', text: 'Script completed\nWall time: 0.1 seconds\nOutput:\n' },
        { type: 'input_text', text: '/tmp/codexproj\n' },
      ] } },
      { type: 'response_item', timestamp: ts(31), payload: { type: 'custom_tool_call', name: 'future_tool', call_id: 'call_unknown_output', input: 'opaque input' } },
      { type: 'response_item', timestamp: ts(32), payload: { type: 'custom_tool_call_output', call_id: 'call_unknown_output', output: [{ type: 'future_content', value: 'must-not-vanish' }] } },
      { type: 'response_item', timestamp: ts(33), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_ap1', input: execApplyPatch(nestedPatch) } },
      { type: 'response_item', timestamp: ts(34), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_ap1', is_error: false, output: [
        { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
        { type: 'input_text', text: '{}' },
      ] } },
      { type: 'response_item', timestamp: ts(35), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_ap2', input: execApplyPatch(directNestedPatch, true) } },
      { type: 'response_item', timestamp: ts(36), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_ap2', output: [
        { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
        { type: 'input_text', text: '{}' },
      ] } },
      { type: 'response_item', timestamp: ts(37), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_ap3', input: execApplyPatch(rejectedNestedPatch) } },
      { type: 'response_item', timestamp: ts(38), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_ap3', is_error: true, output: [
        { type: 'input_text', text: 'Script failed\nWall time 0.1 seconds\nOutput:\n' },
        { type: 'input_text', text: 'apply_patch verification failed' },
      ] } },
      { type: 'response_item', timestamp: ts(39), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_text_only', input: 'const command = "rg tools.apply_patch(patch) ."; text(await tools.exec_command({ cmd: command }));' } },
      { type: 'response_item', timestamp: ts(40), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_text_only', is_error: false, output: 'Script completed\nWall time 0.1 seconds\nOutput:\nno matches' } },
      { type: 'response_item', timestamp: ts(41), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_dynamic', input: 'const patch = buildPatch(); text(await tools.apply_patch(patch));' } },
      { type: 'response_item', timestamp: ts(42), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_dynamic', is_error: false, output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' } },
      { type: 'response_item', timestamp: ts(43), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_multiple', input: `${execApplyPatch(directNestedPatch, true)}\n${execApplyPatch(directNestedPatch, true)}` } },
      { type: 'response_item', timestamp: ts(44), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_multiple', is_error: false, output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' } },
      { type: 'response_item', timestamp: ts(45), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_concat', input: `const patch = ${JSON.stringify(directNestedPatch)} + suffix; text(await tools.apply_patch(patch));` } },
      { type: 'response_item', timestamp: ts(46), payload: { type: 'custom_tool_call_output', call_id: 'call_exec_concat', is_error: false, output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{}' } },
      { type: 'response_item', timestamp: ts(47), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_unconfirmed', input: execApplyPatch(directNestedPatch, true) } },
      { type: 'response_item', timestamp: ts(48), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'waiting for the patch result' }] } },
      { type: 'response_item', timestamp: ts(49), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"grepper needle"}', call_id: 'call_fail1' } },
      { type: 'response_item', timestamp: ts(50), payload: { type: 'function_call_output', call_id: 'call_fail1', output: 'Chunk ID: b12f9c\nWall time: 0.0100 seconds\nProcess exited with code 127\nOriginal token count: 12\nOutput:\nsh: grepper: command not found' } },
    ]),
  );
  return file;
}

function writeChildRollout(): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-01T10-01-00-019f2222-aaaa-7bbb-8ccc-000000000001.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(30), payload: { id: '019f2222-aaaa-7bbb-8ccc-000000000001', cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'codex-sess-1', depth: 1, agent_nickname: 'Linnaeus', agent_role: 'explorer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(31), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(32), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Scan the repo for issues.' }] } },
      { type: 'response_item', timestamp: ts(33), payload: { type: 'function_call', name: 'spawn_agent', arguments: '{"agent_type":"summarizer","message":"Tally the findings.\\nBe brief."}', call_id: 'call_spawn3' } },
      { type: 'response_item', timestamp: ts(34), payload: { type: 'function_call_output', call_id: 'call_spawn3', output: '{"agent_id":"019f2222-aaaa-7bbb-8ccc-000000000004","nickname":"Tallier"}' } },
      { type: 'response_item', timestamp: ts(35), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'zebranugget report from the child' }] } },
      { type: 'event_msg', timestamp: ts(36), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50 } }, rate_limits: {} } },
    ]),
  );
  return file;
}

function writeCurrentChildRollout(): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-01T10-02-00-019f2222-aaaa-7bbb-8ccc-000000000002.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(35), payload: { id: '019f2222-aaaa-7bbb-8ccc-000000000002', cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'codex-sess-1', depth: 1, agent_path: '/root/locate_analytics_range', agent_nickname: 'Cartographer', agent_role: 'context_explorer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(36), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(37), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'copied parent context, not the task label' }] } },
      { type: 'response_item', timestamp: ts(38), payload: { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: '{"agent_type":"summarizer","message":"Summarize what you found.","task_name":"summarize_findings"}', call_id: 'call_spawn4' } },
      { type: 'response_item', timestamp: ts(39), payload: { type: 'function_call_output', call_id: 'call_spawn4', output: '{"task_name":"/root/locate_analytics_range/summarize_findings"}' } },
      { type: 'response_item', timestamp: ts(40), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'current-format child report' }] } },
    ]),
  );
  return file;
}

function writeGrandchildRollout(): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-01T10-03-00-019f2222-aaaa-7bbb-8ccc-000000000003.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(41), payload: { id: '019f2222-aaaa-7bbb-8ccc-000000000003', cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: '019f2222-aaaa-7bbb-8ccc-000000000002', depth: 2, agent_path: '/root/locate_analytics_range/summarize_findings', agent_nickname: 'Chronicler', agent_role: 'summarizer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(42), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(43), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize what you found.' }] } },
      { type: 'response_item', timestamp: ts(44), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'quokkaline grandchild summary' }] } },
    ]),
  );
  return file;
}

function writeLegacyGrandchildRollout(): string {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-01T10-04-00-019f2222-aaaa-7bbb-8ccc-000000000004.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(45), payload: { id: '019f2222-aaaa-7bbb-8ccc-000000000004', cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: '019f2222-aaaa-7bbb-8ccc-000000000001', depth: 2, agent_nickname: 'Tallier', agent_role: 'summarizer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(46), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(47), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Tally the findings.' }] } },
      { type: 'response_item', timestamp: ts(48), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'wombatcount tally from the grandchild' }] } },
    ]),
  );
  return file;
}

function writeOrphanRollout(): string {
  const dir = join(codexDir, '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-02T09-00-00-019f3333-aaaa-7bbb-8ccc-000000000002.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(40), payload: { id: '019f3333-aaaa-7bbb-8ccc-000000000002', cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'codex-gone', depth: 1, agent_nickname: 'Orphan', agent_role: 'explorer' } } } } },
      { type: 'turn_context', timestamp: ts(41), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(42), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'orphan probe text' }] } },
      { type: 'response_item', timestamp: ts(43), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'orphan done' }] } },
    ]),
  );
  return file;
}

function writeLocalRollout(): string {
  const dir = join(codexDir, '2026', '01', '03');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-03T09-00-00-019f4444-aaaa-7bbb-8ccc-000000000003.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(50), payload: { id: 'codex-local-1', cwd: '/tmp/codexproj', cli_version: '0.122.0', model_provider: 'lmstudio', git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(51), payload: { model: 'gpt-5.4', cwd: '/tmp/codexproj' } },
      { type: 'response_item', timestamp: ts(52), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run this offline on my machine' }] } },
      { type: 'response_item', timestamp: ts(53), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first local turn' }] } },
      { type: 'event_msg', timestamp: ts(54), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, output_tokens: 300 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 300 } }, rate_limits: {} } },
      { type: 'response_item', timestamp: ts(55), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second local turn' }] } },
      { type: 'event_msg', timestamp: ts(56), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1500, output_tokens: 400 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100 } }, rate_limits: {} } },
      { type: 'event_msg', timestamp: ts(57), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1500, output_tokens: 400 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100 } }, rate_limits: {} } },
    ]),
  );
  return file;
}

function writeRefusalRollout(): string {
  const dir = join(codexDir, '2026', '01', '08');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-08T09-00-00-019f8888-aaaa-7bbb-8ccc-000000000008.jsonl');
  const scriptFailed = (error: string) => [
    { type: 'input_text', text: 'Script failed\nWall time 4.2 seconds\nOutput:\n' },
    { type: 'input_text', text: `Script error:\n${error}` },
  ];
  const nestedGuardian =
    'exec_command failed for `/bin/zsh -lc \'git push -u origin fix/x\'`: CreateProcess { message: "Rejected(\\"This action was rejected due to unacceptable risk.\\\\nReason: Pushing is an external side effect the user did not ask for.\\\\nThe agent must not attempt to achieve the same outcome via workaround.\\")" }';
  const reviewFailed =
    "This action was rejected due to unacceptable risk.\nReason: Automatic approval review failed: You've hit your usage limit.\nThe agent must not attempt to achieve the same outcome via workaround.";
  const refusedPatch = '*** Begin Patch\n*** Update File: /tmp/codexproj/refused.ts\n@@\n-a\n+b\n*** End Patch';
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-refusals', cwd: '/tmp/codexproj', cli_version: '0.173.0', model_provider: 'openai' } },
      { type: 'turn_context', timestamp: ts(0), payload: { model: 'gpt-5.4', cwd: '/tmp/codexproj' } },
      { type: 'response_item', timestamp: ts(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ship the fix' }] } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_rg1', input: 'text(await tools.exec_command({ cmd: "git push -u origin fix/x" }));' } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'custom_tool_call_output', call_id: 'call_rg1', output: scriptFailed(nestedGuardian) } },
      { type: 'response_item', timestamp: ts(4), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_rg2', input: 'text(await tools.exec_command({ cmd: "rm -rf build" }));' } },
      { type: 'response_item', timestamp: ts(5), payload: { type: 'custom_tool_call_output', call_id: 'call_rg2', output: scriptFailed(reviewFailed) } },
      { type: 'response_item', timestamp: ts(6), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git push --force"}', call_id: 'call_rg3' } },
      { type: 'response_item', timestamp: ts(7), payload: { type: 'function_call_output', call_id: 'call_rg3', output: 'This action was rejected due to unacceptable risk.\nReason: Force-pushing rewrites shared history.' } },
      { type: 'response_item', timestamp: ts(8), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm publish"}', call_id: 'call_ru1' } },
      { type: 'response_item', timestamp: ts(9), payload: { type: 'function_call_output', call_id: 'call_ru1', output: 'exec command rejected by user' } },
      { type: 'response_item', timestamp: ts(10), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_ru2', input: refusedPatch } },
      { type: 'response_item', timestamp: ts(11), payload: { type: 'custom_tool_call_output', call_id: 'call_ru2', output: 'patch rejected by user' } },
      { type: 'response_item', timestamp: ts(12), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_ru3', input: 'text("checking"); text(await tools.exec_command({ cmd: "npm publish" }));' } },
      { type: 'response_item', timestamp: ts(13), payload: { type: 'custom_tool_call_output', call_id: 'call_ru3', output: [
        { type: 'input_text', text: 'Script failed\nWall time 1.0 seconds\nOutput:\nchecking\n' },
        { type: 'input_text', text: 'Script error:\nexec_command failed for `/bin/zsh -lc \'npm publish\'`: CreateProcess { message: "Rejected(\\"rejected by user\\")" }' },
      ] } },
      { type: 'response_item', timestamp: ts(14), payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_rf1', input: 'text(await tools.nope());' } },
      { type: 'response_item', timestamp: ts(15), payload: { type: 'custom_tool_call_output', call_id: 'call_rf1', output: scriptFailed('TypeError: tools.nope is not a function') } },
      { type: 'response_item', timestamp: ts(16), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'everything I tried was refused' }] } },
    ]),
  );
  return file;
}

function writeBootstrapOnlyRollout(): string {
  const dir = join(codexDir, '2026', '01', '04');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-04T09-00-00-019f5555-aaaa-7bbb-8ccc-000000000004.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-title-next', cwd: '/tmp/codexproj' } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: pathlessBootstrap }] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] } },
      { type: 'response_item', timestamp: ts(4), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'name this session from the genuine prompt' }] } },
      { type: 'response_item', timestamp: ts(5), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
    ]),
  );
  return file;
}

function writeMalformedBootstrapRollout(): string {
  const dir = join(codexDir, '2026', '01', '05');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-05T09-00-00-019f6666-aaaa-7bbb-8ccc-000000000005.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-title-malformed', cwd: '/tmp/codexproj' } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>\nKeep this incomplete wrapper visible' }] } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'acknowledged' }] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do not skip to this later prompt' }] } },
    ]),
  );
  return file;
}

function writeCompactionRollout(): string {
  const dir = join(codexDir, '2026', '01', '07');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-07T09-00-00-019f7777-aaaa-7bbb-8ccc-000000000007.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-compact-1', cwd: '/tmp/codexproj' } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'grind through the long haul' }] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'context is filling up' }] } },
      { type: 'event_msg', timestamp: ts(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 120000, cached_input_tokens: 20000, output_tokens: 500 } }, rate_limits: {} } },
      { type: 'compacted', timestamp: ts(5), payload: { message: 'squeezed the long haul into this', replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'replacement history is not a transcript' }] }], window_number: 1 } },
      { type: 'response_item', timestamp: ts(6), payload: { type: 'compaction', id: 'cmp_leak', encrypted_content: 'COMPACTION_ENCRYPTED_BLOB' } },
      { type: 'event_msg', timestamp: ts(7), payload: { type: 'context_compacted' } },
      { type: 'response_item', timestamp: ts(8), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'carry on from the summary' }] } },
      { type: 'response_item', timestamp: ts(9), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'resumed with room to spare' }] } },
      { type: 'event_msg', timestamp: ts(10), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 100 } }, rate_limits: {} } },
    ]),
  );
  return file;
}

function writeGuardianRollouts(): void {
  const dir = join(codexDir, '2026', '01', '06');
  mkdirSync(dir, { recursive: true });

  const linkedFile = join(dir, 'rollout-2026-01-06T09-00-00-codex-guardian-linked.jsonl');
  writeFileSync(
    linkedFile,
    jsonl([
      { type: 'session_meta', timestamp: '2026-01-06T09:00:00.000Z', payload: {
          id: 'codex-guardian-linked', cwd: '/tmp/codexproj', thread_source: 'subagent',
          parent_thread_id: 'codex-sess-1', source: { subagent: { other: 'guardian' } },
        } },
      { type: 'turn_context', timestamp: '2026-01-06T09:00:01.000Z', payload: { model: 'codex-auto-review' } },
      { type: 'response_item', timestamp: '2026-01-06T09:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review this command for approval.' }] } },
      { type: 'response_item', timestamp: '2026-01-06T09:00:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Approved.' }] } },
      { type: 'event_msg', timestamp: '2026-01-06T09:00:04.000Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200 } }, rate_limits: {} } },
    ]),
  );

  const orphanFile = join(dir, 'rollout-2026-01-06T09-01-00-codex-guardian-orphan.jsonl');
  writeFileSync(
    orphanFile,
    jsonl([
      { type: 'session_meta', timestamp: '2026-01-06T09:01:00.000Z', payload: {
          id: 'codex-guardian-orphan', cwd: '/tmp/codexproj', thread_source: 'guardian_review',
          parent_thread_id: 'codex-guardian-ghost-parent', source: { subagent: { other: 'guardian' } },
        } },
      { type: 'turn_context', timestamp: '2026-01-06T09:01:01.000Z', payload: { model: 'codex-auto-review' } },
      { type: 'response_item', timestamp: '2026-01-06T09:01:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review this command for approval.' }] } },
      { type: 'event_msg', timestamp: '2026-01-06T09:01:03.000Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100 } }, rate_limits: {} } },
    ]),
  );
}

function writeThinkingOnlyRollout(): string {
  const dir = join(codexDir, '2026', '01', '08');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-01-08T09-00-00-019f8888-aaaa-7bbb-8ccc-00000000000a.jsonl');
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: '2026-01-08T09:00:00.000Z', payload: { id: 'codex-thinking-only', cwd: '/tmp/codexproj' } },
      { type: 'turn_context', timestamp: '2026-01-08T09:00:01.000Z', payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: '2026-01-08T09:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'think it through, no need to answer yet' }] } },
      { type: 'response_item', timestamp: '2026-01-08T09:00:03.000Z', payload: { type: 'reasoning', summary: [], content: null, encrypted_content: 'enc-thinking-only' } },
    ]),
  );
  return file;
}

function writeGuardianModelSwitchRollouts(): void {
  const dir = join(codexDir, '2026', '01', '09');
  mkdirSync(dir, { recursive: true });

  const parentFile = join(dir, 'rollout-2026-01-09T09-00-00-codex-switch-parent.jsonl');
  writeFileSync(
    parentFile,
    jsonl([
      { type: 'session_meta', timestamp: '2026-01-09T09:00:00.000Z', payload: { id: 'codex-switch-parent', cwd: '/tmp/codexproj' } },
      { type: 'turn_context', timestamp: '2026-01-09T09:00:01.000Z', payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: '2026-01-09T09:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'switch to the other model' }] } },
      { type: 'response_item', timestamp: '2026-01-09T09:00:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'switching' }] } },
      { type: 'turn_context', timestamp: '2026-01-09T09:05:00.000Z', payload: { model: 'gpt-5-nano' } },
      { type: 'response_item', timestamp: '2026-01-09T09:05:01.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'switched' }] } },
    ]),
  );

  const guardianFile = join(dir, 'rollout-2026-01-09T09-06-00-codex-guardian-switch.jsonl');
  writeFileSync(
    guardianFile,
    jsonl([
      { type: 'session_meta', timestamp: '2026-01-09T09:06:00.000Z', payload: {
          id: 'codex-guardian-switch', cwd: '/tmp/codexproj', thread_source: 'subagent',
          parent_thread_id: 'codex-switch-parent', source: { subagent: { other: 'guardian' } },
        } },
      { type: 'turn_context', timestamp: '2026-01-09T09:06:01.000Z', payload: { model: 'codex-auto-review' } },
      { type: 'response_item', timestamp: '2026-01-09T09:06:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review this command for approval.' }] } },
      { type: 'event_msg', timestamp: '2026-01-09T09:06:03.000Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 40 } }, rate_limits: {} } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let getConnection: typeof import('../src/db/duckdb.js').getConnection;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;

beforeAll(async () => {
  writeRollout();
  writeChildRollout();
  writeCurrentChildRollout();
  writeGrandchildRollout();
  writeLegacyGrandchildRollout();
  writeOrphanRollout();
  writeLocalRollout();
  writeBootstrapOnlyRollout();
  writeMalformedBootstrapRollout();
  writeGuardianRollouts();
  writeThinkingOnlyRollout();
  writeGuardianModelSwitchRollouts();
  writeCompactionRollout();
  writeRefusalRollout();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ getConnection, queryRows, closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('Codex session indexing', () => {
  it('lists the Codex session with model from turn_context and a codex agent tag', async () => {
    const sessions = (await get('/api/sessions')).json();
    expect(sessions.map((s: { id: string }) => s.id).sort()).toEqual([
      'codex-compact-1',
      'codex-gone',
      'codex-guardian-ghost-parent',
      'codex-local-1',
      'codex-refusals',
      'codex-sess-1',
      'codex-switch-parent',
      'codex-thinking-only',
      'codex-title-malformed',
      'codex-title-next',
    ]);
    const main = sessions.find((s: { id: string }) => s.id === 'codex-sess-1');
    expect(main.models).toContain('gpt-5.4');
    expect(main.connectorId).toBe('codex');
    expect(main.title).toBe('find the needle in this codex haystack');
    expect(main.titleDerived).toBe(true);
    expect(main.hasSidechain).toBe(true);
  });

  it('uses the first genuine prompt after a pathless bootstrap-only turn', async () => {
    const sessions = (await get('/api/sessions')).json();
    const session = sessions.find((s: { id: string }) => s.id === 'codex-title-next');
    expect(session.title).toBe('name this session from the genuine prompt');
    expect(session.titleDerived).toBe(true);
  });

  it('keeps malformed pathless bootstrap content eligible', async () => {
    const sessions = (await get('/api/sessions')).json();
    const session = sessions.find((s: { id: string }) => s.id === 'codex-title-malformed');
    expect(session.title).toBe('Keep this incomplete wrapper visible');
  });

  it('filters guardian reviews from top-level sessions without hiding ordinary sessions', async () => {
    const sessions = (await get('/api/sessions')).json();
    const ids = sessions.map((s: { id: string }) => s.id);
    expect(ids).toContain('codex-sess-1');
    expect(ids).toContain('codex-gone');
    expect(ids).not.toContain('codex-guardian-linked');
    expect(ids).not.toContain('codex-guardian-orphan');
    expect(ids).not.toContain('codex-guardian-switch');
    expect((await get('/api/sessions/codex-guardian-linked')).statusCode).toBe(404);
    expect((await get('/api/sessions/codex-guardian-orphan')).statusCode).toBe(404);
    expect((await get('/api/sessions/codex-guardian-switch')).statusCode).toBe(404);
  });

  it('counts a linked guardian review under its parent without adding a run, message, or tool count', async () => {
    const conn = await getConnection();
    const [row] = await queryRows(
      conn,
      `SELECT count(*) AS total FROM events WHERE session_id = 'codex-sess-1'`,
    );
    const totalEvents = Number(row!.total);

    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-sess-1');
    expect(s.messageCount).toBe(totalEvents - 1);
    expect(s.hasSidechain).toBe(true);

    const detail = (await get('/api/sessions/codex-sess-1')).json();
    expect(detail.subagents).toHaveLength(4);
    expect(detail.meta.title).toBe('find the needle in this codex haystack');
  });

  it('re-keys an orphaned guardian review to its absent parent id, priced via its own model chain', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-guardian-ghost-parent');
    expect(s).toBeDefined();
    expect(s.messageCount).toBe(0);
    expect(s.hasSidechain).toBe(false);
    expect(s.totalTokens).toBe(600);
    expect(s.totalCostUsd).toBeCloseTo((500 * 3 + 100 * 15) / 1e6, 6);
  });

  it('counts a real thinking-only turn (no text, no tool call) toward message_count', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-thinking-only');
    expect(s).toBeDefined();
    expect(s.messageCount).toBe(2);

    const detail = (await get('/api/sessions/codex-thinking-only')).json();
    expect(detail.meta.messageCount).toBe(2);
    expect(detail.thread).toHaveLength(2);
  });

  it('prices a guardian review at the parent model in effect at review time, not its first turn_context', async () => {
    const conn = await getConnection();
    const [row] = await queryRows(
      conn,
      `SELECT pricing_model, cost_usd FROM events
         WHERE session_id = 'codex-switch-parent' AND model = 'codex-auto-review'`,
    );
    expect(String(row!.pricing_model)).toBe('gpt-5-nano');
    expect(Number(row!.cost_usd)).toBeCloseTo((200 * 0.05 + 40 * 0.4) / 1e6, 8);
  });

  it('tags the project with its agent and groups analytics by agent', async () => {
    const projects = (await get('/api/projects')).json();
    expect(projects[0].connectorIds).toContain('codex');

    const { rows } = (await get('/api/analytics?groupBy=agent')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('codex');
  });

  it('exposes the codex source directory via /api/sources', async () => {
    const sources = (await get('/api/sources')).json();
    expect(sources.some((s: { id: string }) => s.id === 'codex')).toBe(true);
  });

  it('attributes token_count usage (incl. the subagent and a linked guardian review) and computes a gpt-5.4 cost', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-sess-1');
    expect(s.totalTokens).toBe(2650);
    expect(s.totalCostUsd).toBeCloseTo(0.01305, 5);
  });

  it('groups analytics by the OpenAI model', async () => {
    const { rows } = (await get('/api/analytics?groupBy=model')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('gpt-5.4');
  });

  it('zero-rates a session via a local model_provider propagated session-wide', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-local-1');
    expect(s.totalCostUsd).toBe(0);
    expect(s.providers).toEqual(['lmstudio']);
    expect(s.hasLocalProvider).toBe(true);
  });

  it('bills a re-emitted token_count snapshot only once', async () => {
    const sessions = (await get('/api/sessions')).json();
    const s = sessions.find((x: { id: string }) => x.id === 'codex-local-1');
    expect(s.totalTokens).toBe(1500 + 400);
  });

  it('finds the Codex session via full-text search', async () => {
    const { sessions: results } = (await get('/api/search?q=needle')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === 'codex-sess-1')).toBe(true);
  });

  it('surfaces subagent text under the PARENT session in search', async () => {
    const { sessions: results } = (await get('/api/search?q=zebranugget')).json();
    const ids = results.map((r: { sessionId: string }) => r.sessionId);
    expect(ids).toContain('codex-sess-1');
    expect(ids).not.toContain('019f2222-aaaa-7bbb-8ccc-000000000001');
  });

  it("counts a shell command's non-zero exit as a failed tool call", async () => {
    const conn = await getConnection();
    const [row] = await queryRows(
      conn,
      `SELECT count(*) FILTER (WHERE tool_error_text LIKE '%grepper: command not found%') AS failed,
              COALESCE(sum(tool_error_count) FILTER (WHERE tool_error_text LIKE '%grepper%'), 0) AS errors,
              count(*) FILTER (WHERE tool_error_text LIKE '%exited with code 0%') AS false_positives
         FROM events WHERE session_id = 'codex-sess-1'`,
    );
    expect(Number(row!.failed)).toBe(1);
    expect(Number(row!.errors)).toBe(1);
    expect(Number(row!.false_positives)).toBe(0);
  });
});

describe('Codex session detail', () => {
  it('normalizes response_items into a thread with paired tool call/result', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();

    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );
    expect(flat.some((b: Record<string, unknown>) => b.type === 'thinking')).toBe(true);

    const tool = flat.find((b: Record<string, unknown>) => b.kind === 'tool');
    expect(tool).toMatchObject({ name: 'Bash', id: 'call_1' });
    expect((tool.input as { command: string }).command).toBe('ls -la');
    expect(tool.result).toBeTruthy();

    const shellTool = flat.find((b: Record<string, unknown>) => b.id === 'call_2');
    expect(shellTool.name).toBe('Bash');
    expect((shellTool.input as { command: string }).command).toBe('bash -lc "echo hi there"');

    const readTool = flat.find((b: Record<string, unknown>) => b.id === 'call_3');
    expect((readTool.input as { command: string }).command).toBe('cat src/Foo.cs');
    const readOut = readTool.result.content[0].text as string;
    expect(readOut).toContain('using System;');
    expect(readOut).not.toContain('Chunk ID');

    const badTool = flat.find((b: Record<string, unknown>) => b.id === 'call_4');
    expect(badTool.name).toBe('exec_command');
    expect(JSON.stringify(badTool.input)).toContain('ls');

    const allText = JSON.stringify(detail.thread);
    expect(allText).not.toContain('system instructions');
    expect(allText).toContain('found it');

    const img = flat.find(
      (b: Record<string, unknown>) =>
        b.kind === 'attachment' &&
        (b.attachment as { type?: string })?.type === 'image',
    );
    expect(img).toBeTruthy();
    expect((img.attachment as { source: { url: string } }).source.url).toMatch(/^data:image\/png;base64,/);
    expect(allText).not.toContain('codex-clipboard');
  });

  it('nests the subagent rollout at the spawn_agent → Task call', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );

    const task = flat.find((b: Record<string, unknown>) => b.name === 'Task');
    expect(task).toMatchObject({ id: 'call_spawn1' });
    expect(task.input).toMatchObject({
      description: 'Scan the repo for issues.',
      subagent_type: 'explorer',
    });

    expect(detail.subagents).toHaveLength(4);
    const run = detail.subagents.find(
      (candidate: { agentId: string }) => candidate.agentId === '019f2222-aaaa-7bbb-8ccc-000000000001',
    );
    expect(run).toMatchObject({
      agentId: '019f2222-aaaa-7bbb-8ccc-000000000001',
      agentType: 'explorer',
      description: 'Scan the repo for issues.',
      toolUseId: 'call_spawn1',
    });
    expect(JSON.stringify(run.thread)).toContain('zebranugget');
    expect(JSON.stringify(detail.thread)).not.toContain('zebranugget');

    const wait = flat.find((b: Record<string, unknown>) => b.id === 'call_wait1');
    expect(wait.name).toBe('wait_agent');

    const currentTask = flat.find((b: Record<string, unknown>) => b.id === 'call_spawn2');
    expect(currentTask).toMatchObject({ name: 'Task' });
    expect(currentTask.input).toMatchObject({
      description: '/root/locate_analytics_range',
      subagent_type: 'context_explorer',
    });
    const currentRun = detail.subagents.find(
      (candidate: { agentId: string }) => candidate.agentId === '019f2222-aaaa-7bbb-8ccc-000000000002',
    );
    expect(currentRun).toMatchObject({
      agentType: 'context_explorer',
      description: '/root/locate_analytics_range',
      toolUseId: 'call_spawn2',
    });
    expect(JSON.stringify(currentRun.thread)).toContain('current-format child report');
  });

  it('nests depth-2 rollouts at the spawn call inside their depth-1 child', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const runOf = (id: string) =>
      detail.subagents.find((candidate: { agentId: string }) => candidate.agentId === id);
    const spawnUuidIn = (run: { thread: { uuid: string; blocks: { id?: string }[] }[] }, callId: string) =>
      run.thread.find((t) => t.blocks.some((b) => b.id === callId))?.uuid;

    const current = runOf('019f2222-aaaa-7bbb-8ccc-000000000003');
    expect(current).toMatchObject({
      agentType: 'summarizer',
      description: '/root/locate_analytics_range/summarize_findings',
      toolUseId: 'call_spawn4',
      parentAgentId: '019f2222-aaaa-7bbb-8ccc-000000000002',
    });
    expect(current.spawnUuid).toBe(
      spawnUuidIn(runOf('019f2222-aaaa-7bbb-8ccc-000000000002'), 'call_spawn4'),
    );

    const legacy = runOf('019f2222-aaaa-7bbb-8ccc-000000000004');
    expect(legacy).toMatchObject({
      agentType: 'summarizer',
      description: 'Tally the findings.',
      toolUseId: 'call_spawn3',
      parentAgentId: '019f2222-aaaa-7bbb-8ccc-000000000001',
    });
    expect(legacy.spawnUuid).toBe(
      spawnUuidIn(runOf('019f2222-aaaa-7bbb-8ccc-000000000001'), 'call_spawn3'),
    );

    const main = JSON.stringify(detail.thread);
    expect(main).not.toContain('quokkaline grandchild summary');
    expect(main).not.toContain('wombatcount tally from the grandchild');
  });

  it('fans apply_patch out to canonical Write/Edit blocks the changeset keys off', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );

    const write = flat.find((b: Record<string, unknown>) => b.id === 'call_ap1#0');
    expect(write).toMatchObject({ name: 'Write' });
    expect(write.input).toEqual({ file_path: '/tmp/codexproj/notes.md', content: 'hello\nworld' });
    expect(write.result.content[0].text).toBe('Created /tmp/codexproj/notes.md');

    const edit = flat.find((b: Record<string, unknown>) => b.id === 'call_ap1#1');
    expect(edit).toMatchObject({ name: 'MultiEdit' });
    expect(edit.input).toEqual({
      file_path: '/tmp/codexproj/src/app.ts',
      edits: [{ old_string: 'context line\nold value', new_string: 'context line\nnew value' }],
    });

    const single = flat.find((b: Record<string, unknown>) => b.id === 'call_ap2');
    expect(single).toMatchObject({ name: 'MultiEdit' });
    const out = single.result.content[0].text as string;
    expect(out).toContain('Success. Updated');
    expect(out).not.toContain('Exit code');

    const search = flat.find((b: Record<string, unknown>) => b.id === 'call_ts1');
    expect(search).toMatchObject({ name: 'tool_search' });
    expect(search.result).toBeTruthy();
    const web = flat.find((b: Record<string, unknown>) => b.name === 'web_search');
    expect((web.input as { query: string }).query).toBe('codex docs');

    const currentExec = flat.find((b: Record<string, unknown>) => b.id === 'call_exec_current');
    expect(currentExec.result.content[0].text).toBe(
      'Script completed\nWall time: 0.1 seconds\nOutput:\n/tmp/codexproj\n',
    );

    const unknown = flat.find((b: Record<string, unknown>) => b.id === 'call_unknown_output');
    expect(unknown.result.content[0].text).toContain('future_content');
    expect(unknown.result.content[0].text).toContain('must-not-vanish');
  });

  it('demotes a REJECTED apply_patch to raw blocks so Files-changed never sees it', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );

    const failed = flat.filter(
      (b: Record<string, unknown>) => b.id === 'call_ap3#0' || b.id === 'call_ap3#1',
    );
    expect(failed).toHaveLength(2);
    for (const b of failed) {
      expect(b.name).toBe('apply_patch');
      expect((b.input as { file_path?: string }).file_path).toBeUndefined();
      const out = b.result.content[0].text as string;
      expect(out).toContain('Exit code: 1');
      expect(out).toContain('No such file or directory');
    }
    const canonical = flat.filter((b: Record<string, unknown>) =>
      ['Write', 'Edit', 'MultiEdit'].includes(b.name as string),
    );
    for (const b of canonical) {
      expect((b.input as { file_path: string }).file_path).not.toContain('missing.ts');
      expect((b.input as { file_path: string }).file_path).not.toContain('other.ts');
    }
  });

  it('recovers successful nested exec apply_patch calls as canonical edits', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );

    const write = flat.find((b: Record<string, unknown>) => b.id === 'call_exec_ap1#0');
    expect(write).toMatchObject({ name: 'Write' });
    expect(write.input).toEqual({ file_path: '/tmp/codexproj/wrapped.md', content: 'wrapped' });
    expect(write.result.content[0].text).toBe('Created /tmp/codexproj/wrapped.md');

    const edit = flat.find((b: Record<string, unknown>) => b.id === 'call_exec_ap1#1');
    expect(edit).toMatchObject({ name: 'MultiEdit' });
    expect(edit.input).toEqual({
      file_path: '/tmp/codexproj/wrapped.ts',
      edits: [{ old_string: 'old wrapped', new_string: 'new wrapped' }],
    });
    expect(edit.result.content[0].text).toBe('Updated /tmp/codexproj/wrapped.ts');

    const direct = flat.find((b: Record<string, unknown>) => b.id === 'call_exec_ap2');
    expect(direct).toMatchObject({ name: 'MultiEdit' });
    expect(direct.input).toEqual({
      file_path: '/tmp/codexproj/direct-wrapped.ts',
      edits: [{ old_string: 'before', new_string: 'after' }],
    });
    expect(direct.result.content[0].text).toBe('Updated /tmp/codexproj/direct-wrapped.ts');
  });

  it('fails closed for rejected, dynamic, ambiguous, and unconfirmed exec patches', async () => {
    const detail = (await get('/api/sessions/codex-sess-1')).json();
    const flat = detail.thread.flatMap(
      (t: { blocks: Record<string, unknown>[] }) => t.blocks,
    );

    const rejected = flat.find((b: Record<string, unknown>) => b.id === 'call_exec_ap3');
    expect(rejected).toMatchObject({ name: 'exec' });
    expect((rejected.input as { file_path?: string }).file_path).toBeUndefined();
    expect(rejected.result.content[0].text).toContain('Script failed');
    expect(rejected.result.content[0].text).toContain('verification failed');

    for (const id of [
      'call_exec_text_only',
      'call_exec_dynamic',
      'call_exec_multiple',
      'call_exec_concat',
      'call_exec_unconfirmed',
    ]) {
      const raw = flat.find((b: Record<string, unknown>) => b.id === id);
      expect(raw).toMatchObject({ name: 'exec' });
      expect((raw.input as { file_path?: string }).file_path).toBeUndefined();
    }

    const canonical = flat.filter((b: Record<string, unknown>) =>
      ['Write', 'Edit', 'MultiEdit'].includes(b.name as string),
    );
    for (const block of canonical) {
      expect((block.input as { file_path: string }).file_path).not.toContain('rejected-wrapped');
    }
  });

  it('promotes an orphaned subagent (missing parent rollout) to the main thread', async () => {
    const detail = (await get('/api/sessions/codex-gone')).json();
    expect(detail.subagents).toEqual([]);
    const allText = JSON.stringify(detail.thread);
    expect(allText).toContain('orphan probe text');
    expect(allText).toContain('orphan done');
  });
});

describe('Codex refusals', () => {
  it('flags refused calls and failed scripts as errors and reads who refused', async () => {
    const { connectors } = await import('../src/connectors/registry.js');
    const codex = connectors.find((c) => c.id === 'codex')!;
    const rows = await queryRows(
      await getConnection(),
      `SELECT ${codex.refusalKindSql!('e.tool_error_text')} AS kind, p.tool_names AS tools
       FROM events e LEFT JOIN events p ON p.file_path = e.file_path AND p.uuid = e.parent_uuid
       WHERE e.session_id = 'codex-refusals' AND e.tool_error_count > 0
       ORDER BY e.ts`,
    );
    expect(rows).toEqual([
      { kind: 'auto review', tools: 'exec' },
      { kind: 'auto review failure', tools: 'exec' },
      { kind: 'auto review', tools: 'Bash' },
      { kind: 'user', tools: 'Bash' },
      { kind: 'user', tools: 'apply_patch' },
      { kind: 'user', tools: 'exec' },
      { kind: null, tools: 'exec' },
    ]);
    const edits = await queryRows(await getConnection(), `SELECT count(*) AS n FROM file_edits WHERE file_path LIKE '%refused.ts'`);
    expect(Number(edits[0]!.n)).toBe(0);
  });
});

describe('Codex compaction markers', () => {
  it('counts the `compacted` record once and stamps the turn that follows it', async () => {
    const detail = (await get('/api/sessions/codex-compact-1')).json();
    expect(detail.meta.compactionCount).toBe(1);

    const stamped = detail.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    expect(JSON.stringify(stamped[0].blocks)).toContain('carry on from the summary');
    expect(stamped[0].compaction).toMatchObject({
      summary: 'squeezed the long haul into this',
      preTokens: 120000,
      postTokens: 9000,
    });
  });

  it('leaves the encrypted `compaction` item and `context_compacted` out of the thread', async () => {
    const detail = (await get('/api/sessions/codex-compact-1')).json();
    const serialized = JSON.stringify(detail.thread);
    expect(serialized).not.toContain('COMPACTION_ENCRYPTED_BLOB');
    expect(serialized).not.toContain('replacement history is not a transcript');
    expect(detail.meta.messageCount).toBe(4);
    expect(detail.thread.map((t: { role: string }) => t.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
  });
});
