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
    expect(currentExec).toMatchObject({ name: 'Bash', input: { command: 'pwd' } });
    expect(currentExec.result.content[0].text).toBe('/tmp/codexproj\n');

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
      { kind: 'auto review', tools: 'Bash' },
      { kind: 'auto review failure', tools: 'Bash' },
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

type Rec = { type: string; payload: Record<string, unknown> };
interface Tool {
  kind: string;
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: { isError: boolean; content: { text: string }[] };
}

const exec = (call_id: string, input: string): Rec => ({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id, input } });
const out = (call_id: string, text: string): Rec => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id, output: [{ type: 'input_text', text }] } });
const done = (call_id: string, text = '{}'): Rec => out(call_id, `Script completed\nWall time 0.1 seconds\nOutput:\n${text}`);
const yielded = (call_id: string, cell: string): Rec => out(call_id, `Script running with cell ID ${cell}\nWall time 10.0 seconds\nOutput:\n`);
const wait = (call_id: string, cell_id: string): Rec => ({ type: 'response_item', payload: { type: 'function_call', name: 'wait', call_id, arguments: JSON.stringify({ cell_id }) } });
const waited = (call_id: string, text = '{}'): Rec => ({ type: 'response_item', payload: { type: 'function_call_output', call_id, output: `Script completed\nWall time 12.0 seconds\nOutput:\n${text}` } });
const completed = (item: Record<string, unknown>): Rec => ({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 't', turn_id: 'u', item } });
const shell = (call_id: string, cmd: string): Rec => ({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) } });
const callOut = (call_id: string, output: string): Rec => ({ type: 'response_item', payload: { type: 'function_call_output', call_id, output } });
const started = (turn_id: string): Rec => ({ type: 'event_msg', payload: { type: 'task_started', turn_id } });
const context = (turn_id: string): Rec => ({ type: 'turn_context', payload: { turn_id, model: 'gpt-5.4' } });

async function indexSessions(day: string, cwd: string, sessions: Record<string, Rec[]>): Promise<void> {
  const dir = join(codexDir, '2026', '01', day);
  mkdirSync(dir, { recursive: true });
  for (const [id, records] of Object.entries(sessions)) {
    const all: Rec[] = [
      { type: 'session_meta', payload: { id, cwd } },
      { type: 'turn_context', payload: { model: 'gpt-5.4' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'change the files' }] } },
      ...records,
    ];
    writeFileSync(join(dir, `rollout-2026-01-${day}T09-00-00-${id}.jsonl`), jsonl(all.map((r, i) => ({ timestamp: ts(i), ...r }))));
  }
  const { reindex } = await import('../src/data/indexing/index.js');
  await reindex();
}

const toolsOf = async (id: string): Promise<Tool[]> =>
  (await get(`/api/sessions/${id}`)).json().thread.flatMap((t: { blocks: Tool[] }) => t.blocks.filter((b) => b.kind === 'tool'));

describe('Codex file changes recorded while a script runs', () => {
  const at = (file: string): string => `/tmp/codexrec/${file}`;
  const patchOf = (...files: string[]): string =>
    `*** Begin Patch\n${files.map((f) => `*** Update File: ${at(f)}\n@@\n-old\n+new\n`).join('')}*** End Patch`;
  const applied = (...files: string[]): string => `await tools.apply_patch(${JSON.stringify(patchOf(...files))})`;

  const failed = (call_id: string): Rec => out(call_id, 'Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\napply_patch verification failed');
  let items = 0;
  const record = (changes: unknown, extra: Record<string, unknown> = {}): Rec =>
    completed({ type: 'FileChange', id: `exec-${items++}`, status: 'completed', stdout: '', stderr: '', changes, ...extra });
  const update = (...files: string[]): Record<string, unknown> =>
    Object.fromEntries(files.map((f) => [at(f), { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n', move_path: null }]));

  const sessions: Record<string, Rec[]> = {
    'rec-static': [
      exec('c_direct', `text(${applied('direct.ts')})`), record(update('direct.ts')), done('c_direct'),
      exec('c_direct_semi', `text(${applied('direct-semi.ts')});`), record(update('direct-semi.ts')), done('c_direct_semi'),
      exec('c_const', `const patch = ${JSON.stringify(patchOf('const.ts'))}; text(await tools.apply_patch(patch))`), record(update('const.ts')), done('c_const'),
      exec('c_const_semi', execApplyPatch(patchOf('const-semi.ts'))), record(update('const-semi.ts')), done('c_const_semi'),
      exec('c_two', `text(${applied('two-a.ts', 'two-b.ts')})`), record(update('two-a.ts', 'two-b.ts')), done('c_two'),
    ],
    'rec-second-call': [
      exec('c1', `text(${applied('mixed.ts')}); text(await tools.mcp__codex_app__update_running_summary({ text: "s" }))`),
      record(update('mixed.ts')),
      completed({ type: 'McpToolCall', id: 'exec-mcp', server: 'codex_app', tool: 'update_running_summary', status: 'completed' }),
      done('c1', '{}\nsummary updated'),
    ],
    'rec-two-patches': [
      exec('c1', `text(${applied('one.ts')}); text(${applied('two.ts', 'three.ts')});`),
      record(update('one.ts')), record(update('two.ts', 'three.ts')), done('c1'),
    ],
    'rec-loop': [
      exec('c1', 'for (const patch of patches) text(await tools.apply_patch(patch));'),
      record({ [at('made.md')]: { type: 'add', content: 'a\nb\n' } }),
      record({ [at('gone.md')]: { type: 'delete', content: 'x\n' } }),
      record(update('same.ts')), record(update('same.ts')), done('c1'),
    ],
    'rec-variable': [
      exec('c1', `const result = ${applied('kept.ts')}; text(result.output);`), record(update('kept.ts')), done('c1'),
    ],
    'rec-failed': [
      exec('c_static', `text(${applied('no-static.ts')})`), failed('c_static'),
      exec('c_declined', `text(${applied('no-declined.ts')})`), record(update('no-declined.ts'), { status: 'declined' }), failed('c_declined'),
      exec('c_caught', `try { ${applied('no-caught.ts')} } catch { text("skipped") }`), record(update('no-caught.ts'), { status: 'declined' }), done('c_caught', 'skipped'),
      exec('c_status', `const r = ${applied('no-status.ts')}; text(r);`), record(update('no-status.ts'), { status: 'failed' }), done('c_status'),
      exec('c_first', `text(${applied('first.ts')}); text(${applied('no-second.ts')});`), record(update('first.ts')), failed('c_first'),
    ],
    'rec-static-declined': [
      exec('c_declined', `text(${applied('no-declined.ts')})`), record(update('no-declined.ts'), { status: 'declined' }), done('c_declined'),
      exec('c_failed', `text(${applied('no-failed.ts')})`), record(update('no-failed.ts'), { status: 'failed' }), done('c_failed'),
    ],
    'rec-background': [
      exec('c_bg', `const r = ${applied('bg-1.ts')}; text(r); text(${applied('bg-2.ts')}); text(${applied('bg-3.ts')});`),
      yielded('c_bg', '7'),
      record(update('bg-1.ts')),
      exec('c_ls', 'text(await tools.exec_command({ cmd: "ls" }));'), record(update('bg-2.ts')), done('c_ls'),
      wait('w1', '7'), record(update('bg-3.ts')), waited('w1'),
    ],
    'rec-background-static': [
      exec('c_bg', `text(${applied('slow.ts')})`), yielded('c_bg', '7'),
      wait('w1', '7'), record(update('slow.ts')), waited('w1'),
    ],
    'rec-background-and-static': [
      exec('c_bg', `const r = ${applied('bg.ts')}; text(r);`), yielded('c_bg', '7'),
      exec('c_static', `text(${applied('static.ts')})`),
      record(update('bg.ts')), record(update('static.ts')), done('c_static'),
      wait('w1', '7'), waited('w1'),
    ],
    'rec-static-in-background': [
      exec('c_static', `text(${applied('static.ts')})`), yielded('c_static', '7'),
      exec('c_other', `const r = ${applied('other.ts')}; text(r);`),
      record(update('static.ts')), record(update('other.ts')), done('c_other'),
      wait('w1', '7'), waited('w1'),
    ],
    'rec-static-beside-other': [
      exec('c_static', `text(${applied('static.ts')})`),
      exec('c_other', `const r = ${applied('other.ts')}; text(r);`),
      record(update('static.ts')), record(update('other.ts')), done('c_static'), done('c_other'),
    ],
    ...Object.fromEntries(
      [['src', 'src/a.ts'], ['dot', './a.ts']].map(([name, path]) => [
        `rec-relative-${name}`,
        [
          exec('c_bg', `const r = ${applied('lib/b.ts')}; text(r);`), yielded('c_bg', '7'),
          exec('c_static', `text(await tools.apply_patch(${JSON.stringify(patchOf('a.ts').replace(at('a.ts'), path!))}))`),
          record(update('lib/b.ts')), record(update(path!.replace('./', ''))), done('c_static'),
          wait('w1', '7'), waited('w1'),
        ],
      ]),
    ),
    'rec-same-name': [
      exec('c_bg', `const r = ${applied('lib/a.ts')}; text(r);`), yielded('c_bg', '7'),
      exec('c_static', `text(await tools.apply_patch(${JSON.stringify(patchOf('a.ts').replace(at('a.ts'), './a.ts'))}))`),
      record(update('lib/a.ts')), record(update('a.ts')), done('c_static'),
      wait('w1', '7'), waited('w1'),
    ],
    'rec-intercepted': [
      exec('c_bg', `const r = ${applied('bg.ts')}; text(r);`), yielded('c_bg', '7'),
      shell('c_shell', "apply_patch <<'EOF'\n...\nEOF"),
      record(update('in-a.ts', 'in-b.ts'), { id: 'c_shell' }), callOut('c_shell', 'Success. Updated the following files:'),
      shell('c_refused', "apply_patch <<'EOF'\n...\nEOF"),
      record(update('no-refused.ts'), { id: 'c_refused', status: 'declined' }), callOut('c_refused', 'exec command rejected by user'),
      { type: 'response_item', payload: { type: 'function_call', namespace: 'mcp__docs', name: 'search', call_id: 'c_mcp', arguments: '{}' } },
      completed({ type: 'McpToolCall', id: 'c_mcp', server: 'docs', tool: 'search', status: 'completed' }), callOut('c_mcp', 'found'),
      wait('w1', '7'), waited('w1'),
    ],
    'rec-interrupted': [
      started('turn-1'), context('turn-1'),
      exec('c_cut', `text(${applied('cut.ts')}); text(${applied('never.ts')});`), record(update('cut.ts')),
      started('turn-2'),
      record(update('no-stray.ts')),
      exec('c_cut_static', `text(${applied('cut-static.ts')})`), record(update('cut-static.ts')),
      context('turn-3'),
      exec('c_new', `const r = ${applied('new.ts')}; text(r);`), record(update('new.ts')), done('c_new'),
    ],
    'rec-reused-id': ['one.ts', 'two.ts'].flatMap((f) => [
      exec('call_0', `const r = ${applied(f)}; text(r);`), record(update(f)), done('call_0'),
    ]),
    'rec-direct': [
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c_alone', input: patchOf('alone.ts') } },
      record(update('alone.ts'), { id: 'c_alone' }), out('c_alone', 'Done!'),
      exec('c_bg', `const r = ${applied('bg.ts')}; text(r);`), yielded('c_bg', '7'),
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c_during', input: patchOf('during.ts') } },
      record(update('during.ts'), { id: 'c_during' }), out('c_during', 'Done!'),
      wait('w1', '7'), record(update('bg.ts')), waited('w1'),
    ],
    'rec-pending': [
      started('turn-1'), context('turn-1'),
      exec('c1', `text(${applied('a.ts')}); text(${applied('b.ts')});`), record(update('a.ts')), context('turn-1'),
    ],
    'rec-pending-static': [exec('c1', `text(${applied('a.ts')})`), record(update('a.ts'))],
    'rec-after-unanswered': [
      exec('c_cut', `const r = ${applied('cut.ts')}; text(r);`),
      exec('c_bg', `const r = ${applied('later.ts')}; text(r);`), yielded('c_bg', '7'),
      wait('w1', '7'), record(update('later.ts')), waited('w1'),
    ],
    'rec-malformed': [
      exec('c1', 'for (const patch of patches) text(await tools.apply_patch(patch));'),
      record(undefined), record(null), record('text'), record([]),
      record({ [at('no-type.ts')]: { type: 'rename', content: 'x' } }),
      record({ [at('no-null.ts')]: null }),
      completed({ type: 'FileChange' }),
      { type: 'event_msg', payload: { type: 'item_completed' } },
      record(update('good.ts')), done('c1'),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'still here' }] } },
    ],
  };

  beforeAll(() => indexSessions('10', '/tmp/codexrec', sessions));

  const brief = (tools: Tool[]): unknown[] =>
    tools.map((b) => (b.input.file_path ? [b.id, b.name, b.input.file_path, b.result?.content[0]?.text] : [b.id, b.name]));
  const updated = (id: string, file: string): unknown[] => [id, 'MultiEdit', at(file), `Updated ${at(file)}`];

  it('replaces a script that only applies one static patch, with or without the last semicolon, and ignores its record', async () => {
    const tools = await toolsOf('rec-static');
    expect(brief(tools)).toEqual([
      updated('c_direct', 'direct.ts'),
      updated('c_direct_semi', 'direct-semi.ts'),
      updated('c_const', 'const.ts'),
      updated('c_const_semi', 'const-semi.ts'),
      updated('c_two#0', 'two-a.ts'),
      updated('c_two#1', 'two-b.ts'),
    ]);
    expect(tools[0]!.input.edits).toEqual([{ old_string: 'old', new_string: 'new' }]);
  });

  it('keeps a script with a second tool call, its full output and its MCP call beside the recorded edit', async () => {
    const tools = await toolsOf('rec-second-call');
    expect(brief(tools)).toEqual([['c1', 'exec'], updated('c1#0', 'mixed.ts')]);
    expect(tools[0]!.input.input).toContain('update_running_summary');
    expect(tools[0]!.result!.content[0]!.text).toBe('Script completed\nWall time 0.1 seconds\nOutput:\n{}\nsummary updated');
    expect(tools[1]!.input.edits).toEqual([{ old_string: 'old', new_string: 'new' }]);
    const rows = await queryRows(
      await getConnection(),
      `SELECT nested_tool_names FROM events WHERE session_id = 'rec-second-call' AND nested_tool_names <> ''`,
    );
    expect(rows).toEqual([{ nested_tool_names: 'mcp__codex_app__update_running_summary' }]);
  });

  it('lists every recorded file of a script with two patches, a loop or a kept result', async () => {
    expect(brief(await toolsOf('rec-two-patches'))).toEqual([
      ['c1', 'exec'], updated('c1#0', 'one.ts'), updated('c1#1', 'two.ts'), updated('c1#2', 'three.ts'),
    ]);
    expect(brief(await toolsOf('rec-loop'))).toEqual([
      ['c1', 'exec'],
      ['c1#0', 'Write', at('made.md'), `Created ${at('made.md')}`],
      ['c1#1', 'Edit', at('gone.md'), `Deleted ${at('gone.md')}`],
      updated('c1#2', 'same.ts'),
      updated('c1#3', 'same.ts'),
    ]);
    expect(brief(await toolsOf('rec-variable'))).toEqual([['c1', 'exec'], updated('c1#0', 'kept.ts')]);
  });

  it('lists no failed or declined patch, but one that was applied before its script failed', async () => {
    const tools = await toolsOf('rec-failed');
    expect(brief(tools)).toEqual([
      ['c_static', 'exec'],
      ['c_declined', 'exec'],
      ['c_caught', 'exec'],
      ['c_status', 'exec'],
      ['c_first', 'exec'],
      updated('c_first#0', 'first.ts'),
    ]);
    const errors = tools.filter((b) => b.result!.isError).map((b) => b.id);
    expect(errors).toEqual(['c_static', 'c_declined', 'c_first']);
    expect(tools.find((b) => b.id === 'c_first')!.result!.content[0]!.text).toContain('verification failed');
  });

  it('lists no static patch whose record says declined or failed, even when its script completed', async () => {
    expect(brief(await toolsOf('rec-static-declined'))).toEqual([['c_declined', 'exec'], ['c_failed', 'exec']]);
  });

  it('gives a record to the script that runs in the background, also while another script is open', async () => {
    const edits = brief((await toolsOf('rec-background')).filter((b) => b.name !== 'wait'));
    expect(edits).toEqual([
      ['c_bg', 'exec'], updated('c_bg#0', 'bg-1.ts'), updated('c_bg#1', 'bg-2.ts'), updated('c_bg#2', 'bg-3.ts'),
      ['c_ls', 'Bash'],
    ]);
  });

  it('replaces a static script that ends in the background by its patch, once', async () => {
    const tools = (await toolsOf('rec-background-static')).filter((b) => b.name !== 'wait');
    expect(brief(tools)).toEqual([updated('c_bg', 'slow.ts')]);
  });

  it('keeps the patch of a background script that lands while a static patch script is open', async () => {
    const edits = (await toolsOf('rec-background-and-static')).filter((b) => b.input.file_path);
    expect(edits.map((b) => b.input.file_path).sort()).toEqual([at('bg.ts'), at('static.ts')]);
  });

  it.each([
    ['rec-static-in-background', ['other.ts', 'static.ts']],
    ['rec-static-beside-other', ['other.ts', 'static.ts']],
  ])('lists the patches of a static script and of a later one once each (%s)', async (id, files) => {
    const edits = (await toolsOf(id)).filter((b) => b.input.file_path);
    expect(edits.map((b) => b.input.file_path).sort()).toEqual(files.map(at));
    expect(edits.find((b) => b.input.file_path === at('other.ts'))!.id).toBe('c_other#0');
  });

  it.each([
    ['rec-relative-src', 'src/a.ts', 'lib/b.ts'],
    ['rec-relative-dot', 'a.ts', 'lib/b.ts'],
    ['rec-same-name', 'a.ts', 'lib/a.ts'],
  ])('tells the record of a static patch with a relative path from one of a background script (%s)', async (id, own, other) => {
    const edits = (await toolsOf(id)).filter((b) => b.input.file_path);
    expect(edits.map((b) => [b.id, b.input.file_path])).toEqual([['c_bg#0', at(other)], ['c_static', at(own)]]);
  });

  it('lists a patch that Codex took from a shell command after that call, and adds no nested MCP name for a direct call', async () => {
    const tools = await toolsOf('rec-intercepted');
    expect(brief(tools.filter((b) => b.name !== 'wait'))).toEqual([
      ['c_bg', 'exec'],
      ['c_shell', 'Bash'], updated('c_shell#0', 'in-a.ts'), updated('c_shell#1', 'in-b.ts'),
      ['c_refused', 'Bash'],
      ['c_mcp', 'mcp__docs__search'],
    ]);
    expect(tools.find((b) => b.id === 'c_shell')!.result!.content[0]!.text).toContain('Success. Updated');
    const rows = await queryRows(
      await getConnection(),
      `SELECT nested_tool_names FROM events WHERE session_id = 'rec-intercepted' AND nested_tool_names <> ''`,
    );
    expect(rows).toEqual([]);
  });

  it('lists what an interrupted script applied once a later turn started, and nothing of that turn under it', async () => {
    const tools = await toolsOf('rec-interrupted');
    expect(brief(tools)).toEqual([
      ['c_cut', 'exec'], ['c_cut#0', 'MultiEdit', at('cut.ts'), undefined],
      ['c_cut_static', 'MultiEdit', at('cut-static.ts'), undefined],
      ['c_new', 'exec'], updated('c_new#0', 'new.ts'),
    ]);
    expect(tools.filter((b) => b.result).map((b) => b.id)).toEqual(['c_new', 'c_new#0']);
  });

  it('keeps the recorded edits of two scripts that share a call id', async () => {
    const edits = (await toolsOf('rec-reused-id')).filter((b) => b.input.file_path);
    expect(edits.map((b) => b.input.file_path)).toEqual([at('one.ts'), at('two.ts')]);
    const rows = await queryRows(
      await getConnection(),
      `SELECT file_path FROM file_edits WHERE session_id = 'rec-reused-id' AND edit_canonical ORDER BY file_path`,
    );
    expect(rows.map((r) => r.file_path)).toEqual([at('one.ts'), at('two.ts')]);
  });

  it('lists a direct apply_patch with its record once, also while a script runs in the background', async () => {
    const edits = (await toolsOf('rec-direct')).filter((b) => b.input.file_path);
    expect(edits.map((b) => [b.id, b.input.file_path])).toEqual([
      ['c_alone', at('alone.ts')],
      ['c_bg#0', at('bg.ts')],
      ['c_during', at('during.ts')],
    ]);
  });

  it.each(['rec-pending', 'rec-pending-static'])('shows only the raw call while its turn runs and it has no output (%s)', async (id) => {
    const tools = await toolsOf(id);
    expect(brief(tools)).toEqual([['c1', 'exec']]);
    expect(tools[0]!.result).toBeUndefined();
  });

  it('does not lose a record to an older script that never got an output', async () => {
    const edits = (await toolsOf('rec-after-unanswered')).filter((b) => b.input.file_path);
    expect(edits.map((b) => [b.id, b.input.file_path])).toEqual([['c_bg#0', at('later.ts')]]);
  });

  it('ignores malformed records and keeps the rest of the session', async () => {
    expect(brief(await toolsOf('rec-malformed'))).toEqual([['c1', 'exec'], updated('c1#0', 'good.ts')]);
    expect((await get('/api/sessions/rec-malformed')).body).toContain('still here');
  });
});

describe('Codex shell commands that a script runs', () => {
  const run = (cmd: string): string => `await tools.exec_command({cmd:${JSON.stringify(cmd)},workdir:"/w"})`;
  const printOutput = (cmd: string): string => `const r = ${run(cmd)}; text(r.output);`;
  const printResult = (cmd: string): string => `const r = ${run(cmd)}; text(r);`;
  const result = (output: string, exit_code: number): string =>
    JSON.stringify({ chunk_id: 'a', wall_time_seconds: 0.1, exit_code, original_token_count: 3, output });
  const unfinished = (session_id: number, output: string): string =>
    JSON.stringify({ chunk_id: 'a', wall_time_seconds: 1, session_id, original_token_count: 3, output });
  const poll = (session_id: number): string => `text(await tools.write_stdin({session_id:${session_id},chars:""}));`;
  let items = 0;
  const ran = (cmd: string, output: string, exit_code = 0, extra: Record<string, unknown> = {}): Rec =>
    completed({
      type: 'CommandExecution', id: `exec-${items++}`, process_id: String(9000 + items), command: ['/bin/zsh', '-lc', cmd], cwd: '/w',
      source: 'unified_exec_startup', status: exit_code === 0 ? 'completed' : 'failed', aggregated_output: output, exit_code, ...extra,
    });
  const declined = (cmd: string, refusal: string): Rec => ran(cmd, refusal, -1, { status: 'declined' });
  const edited = (file: string): Rec =>
    completed({
      type: 'FileChange', id: `exec-${items++}`, status: 'completed',
      changes: { [file]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n', move_path: null } },
    });

  const forms: [name: string, script: string, command: string, printed: string, shown: string][] = [
    ['output', 'const r = await tools.exec_command({cmd:"ls x",workdir:"/w"}); text(r.output);', 'ls x', 'a\nb\n', 'a\nb\n'],
    ['output without semicolons', 'const r = await tools.exec_command({cmd:"ls x"})\ntext(r.output)', 'ls x', 'a', 'a'],
    ['result', 'const r = await tools.exec_command({cmd:"ls x"}); text(r);', 'ls x', result('a\n', 0), 'a\n'],
    ['result as JSON', 'const r = await tools.exec_command({cmd:"ls x"}); text(JSON.stringify(r));', 'ls x', result('a', 0), 'a'],
    ['direct result', 'text(await tools.exec_command({cmd:"ls x"}));', 'ls x', result('a', 0), 'a'],
    ['direct output', 'text((await tools.exec_command({cmd:"ls x"})).output);', 'ls x', 'a', 'a'],
    ['quoted keys', 'text(await tools.exec_command({"cmd":"ls x","workdir":"/w"}));', 'ls x', result('a', 0), 'a'],
    [
      'extra keys',
      'const r = await tools.exec_command({sandbox_permissions:"require_escalated",prefix_rule:["ls","x"],justification:"a cmd: \\"no\\"",cmd:"ls x",yield_time_ms:1000}); text(r.output);',
      'ls x', 'a', 'a',
    ],
    ['pragma', '// @exec: {"yield_time_ms": 1000}\nconst r = await tools.exec_command({cmd:"ls x"});\ntext(r.output);\n', 'ls x', 'a', 'a'],
    ['template text', 'const r = await tools.exec_command({cmd:"ls x"}); text(`exit ${r.exit_code}\\n${r.output}`);', 'ls x', 'exit 0\na', 'exit 0\na'],
    ['escapes', String.raw`const r = await tools.exec_command({cmd:"grep \"a b\" x.txt \\\n  | wc -l"}); text(r.output);`, 'grep "a b" x.txt \\\n  | wc -l', '1', '1'],
    ['fixed template command', "const r = await tools.exec_command({cmd:`ls\nx`}); text(r.output);", 'ls\nx', 'a', 'a'],
    ['words of other calls in the command', 'const r = await tools.exec_command({cmd:"npm run eval -- tools.write_stdin"}); text(r.output);', 'npm run eval -- tools.write_stdin', 'a', 'a'],
    ['words of other calls in the text', 'const r = await tools.exec_command({cmd:"uptime"}); text(`load and tools: ${r.output}`);', 'uptime', 'load and tools: a', 'load and tools: a'],
  ];
  const rawScripts: [name: string, script: string, commands: string[]][] = [
    ['several', `const a = ${run('ls a')}; const b = ${run('ls b')}; text(a.output + b.output);`, ['ls a', 'ls b']],
    ['loop', 'for (const f of ["a","b"]) text(await tools.exec_command({cmd:"cat " + f}));', ['cat a', 'cat b']],
    ['dynamic', 'const path = "a.ts"; const r = await tools.exec_command({cmd:`cat ${path}`}); text(r.output);', ['cat a.ts']],
    ['dynamic-first', 'const r = await tools.exec_command({cmd:`cat ${globalThis.path}`}); text(r.output);', ['cat b.ts']],
    ['loaded', 'text(await eval(load("sh"))("ls"));', ['ls']],
    ['other-tool', `const r = ${run('ls')}; text(r.output); text(await tools.view_image({path:"a.png"}));`, ['ls']],
  ];

  const sessions: Record<string, Rec[]> = {
    'cmd-forms': forms.flatMap(([, script, , printed], i) => [exec(`c${i}`, script), done(`c${i}`, printed)]),
    'cmd-forms-recorded': forms.flatMap(([, script, command, printed], i) => [
      exec(`c${i}`, script), ran(command, 'a'), done(`c${i}`, printed),
    ]),
    'cmd-text-output': [
      exec('c1', printOutput('ls x')),
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Script completed\nWall time 0.1 seconds\nOutput:\na' } },
    ],
    'cmd-exit-recorded': [
      exec('c_output', printOutput('grep a x')), ran('grep a x', '', 1), done('c_output', ''),
      exec('c_result', printResult('make')), ran('make', 'no rule', 2), done('c_result', result('no rule', 2)),
      exec('c_ok', printOutput('ls')), ran('ls', 'a'), done('c_ok', 'a'),
    ],
    'cmd-exit-printed': [
      exec('c_result', printResult('make')), done('c_result', result('no rule', 2)),
      exec('c_json', `const r = ${run('grep a x')}; text(JSON.stringify(r));`), done('c_json', result('', 1)),
      exec('c_direct', `text(${run('false')});`), done('c_direct', result('', 1)),
      exec('c_untold', printOutput('make')), done('c_untold', 'no rule'),
    ],
    'cmd-exit-lookalike': [
      exec('c_output', printOutput('cat old.json')), done('c_output', result('old', 1)),
      exec('c_direct', `text((${run('cat old.json')}).output);`), done('c_direct', result('old', 1)),
      exec('c_recorded', printOutput('cat old.json')), ran('cat old.json', result('old', 1)), done('c_recorded', result('old', 1)),
    ],
    'cmd-script-failed': [
      exec('c1', `const r = ${run('make')}; if (r.exit_code) throw new Error("stop");`), ran('make', 'no rule', 2),
      out('c1', 'Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nError: stop'),
    ],
    ...Object.fromEntries(
      rawScripts.flatMap(([name, script, commands]) => [
        [`cmd-raw-${name}`, [exec('c1', script), ...commands.map((c, i) => ran(c, `out ${i}`, i)), done('c1', 'all')]],
        [`cmd-raw-${name}-unrecorded`, [exec('c1', script), done('c1', 'all')]],
      ]),
    ),
    'cmd-with-edits': [
      exec('c1', 'for (const step of steps) await step(tools);'),
      edited('/w/a.ts'), ran('ls', 'a.ts'), ran('false', '', 1), edited('/w/b.ts'), done('c1', 'all'),
    ],
    'cmd-late-session-id': [
      exec('c_start', printResult('npm test')), done('c_start', unfinished(123, 'begin')),
      exec('c_poll', poll(123)), ran('npm test', 'begin\n1 failed', 1, { process_id: '123' }), done('c_poll', result('1 failed', 1)),
    ],
    'cmd-late-text': [
      exec('c_start', printOutput('npm test')), done('c_start', 'begin'),
      exec('c_poll', poll(123)), ran('npm test', 'begin\n1 failed', 1, { process_id: '123' }), done('c_poll', '1 failed'),
    ],
    'cmd-late-alone': [
      exec('c_start', printOutput('npm test')), done('c_start', 'begin'), ran('npm test', 'begin\n1 failed', 1),
    ],
    'cmd-late-of-several': [
      exec('c_start', `for (const c of cmds) text(await tools.exec_command({cmd:c}));`),
      ran('ls', 'a'), done('c_start', `${result('a', 0)}\n${unfinished(123, 'begin')}`),
      exec('c_ls', printOutput('pwd')), ran('npm test', 'begin\n1 failed', 1, { process_id: '123' }), ran('pwd', '/w'), done('c_ls', '/w'),
    ],
    ...Object.fromEntries(
      Object.entries({ poll: poll(123), command: printOutput('pwd') }).map(([name, script]) => [
        `cmd-late-named-${name}`,
        [
          exec('c_start', `const a = ${run('ls')}; const b = ${run('npm test')}; text(a.output + b.output);`),
          ran('ls', 'a'), done('c_start', 'a begin'),
          exec('c_next', script), ran('npm test', 'begin\n1 failed', 1, { process_id: '123' }), done('c_next', 'next'),
        ],
      ]),
    ),
    'cmd-late-cell': [
      exec('c_start', printOutput('npm test')), yielded('c_start', '5'),
      exec('c_ls', printOutput('ls')), ran('npm test', '1 failed', 1), ran('ls', 'a'), done('c_ls', 'a'),
      wait('w1', '5'), waited('w1', '1 failed'),
    ],
    'cmd-wait-printed': [
      exec('c_result', printResult('make')), yielded('c_result', '3'), wait('w1', '3'), waited('w1', result('bad', 1)),
      exec('c_output', printOutput('cat old.json')), yielded('c_output', '4'), wait('w2', '4'), waited('w2', result('bad', 1)),
    ],
    'cmd-parallel-named': [
      exec('c_single', `text(await tools.exec_command({cmd:'echo it\\'s'})); text(${run('ls a')});`), yielded('c_single', '3'),
      exec('c_template', `text(await tools.exec_command({cmd:\`cat "b"\nls\`})); text(${run('ls b')});`), yielded('c_template', '4'),
      exec('c_last', `text(${run('ls a/x')}); text(${run('ls b/x')});`), yielded('c_last', '5'),
      ran('ls a/x', 'ax'), ran('ls b', 'no b', 1), ran("echo it's", "it's"), ran('cat "b"\nls', 'b'), ran('ls a', 'a'), ran('ls b/x', 'bx'),
      wait('w1', '3'), waited('w1'), wait('w2', '4'), waited('w2'), wait('w3', '5'), waited('w3'),
    ],
    'cmd-printed-session-id': [
      exec('c_cat', printOutput('cat old.json')), ran('cat old.json', '{"session_id":123}'), done('c_cat', '{"session_id":123}'),
      exec('c_make', printOutput('make')), ran('make', 'no rule', 2, { process_id: '123' }), done('c_make', 'no rule'),
    ],
    'cmd-repeated': [
      exec('c_old', printOutput('git status')), done('c_old', 'clean'),
      exec('c_new', `text(${run('git status')}); text(${run('git diff')});`),
      ran('git status', 'broken', 128), ran('git diff', ''), done('c_new', 'all'),
    ],
    'cmd-repeated-parallel': [
      exec('c_old', printOutput('npm test')), done('c_old', 'passed'),
      exec('c_new', `const all = await Promise.all([${[run('git status'), run('npm test')].map((c) => c.replace('await ', '')).join(', ')}]); text(all);`),
      ran('git status', 'clean'), ran('npm test', '1 failed', 1), done('c_new', 'all'),
    ],
    'cmd-reused-process-id': [
      shell('c_bg', 'npm test'), callOut('c_bg', 'Chunk ID: a\nWall time: 1 seconds\nProcess running with session ID 77\nOutput:\nbegin'),
      ran('npm test', 'begin\npassed', 0, { id: 'c_bg', process_id: '77' }),
      exec('c_later', printOutput('make')), ran('make', 'no rule', 2, { process_id: '77' }), done('c_later', 'no rule'),
    ],
    'cmd-parallel': [
      exec('c_a', printOutput('ls a')), exec('c_b', printOutput('ls b')), exec('c_c', 'for (const c of cmds) text(await tools.exec_command({cmd:c}));'),
      ran('ls c', 'c'), ran('ls b', 'no b', 1), ran('ls a', 'a'), done('c_a', 'a'), done('c_b', 'no b'), done('c_c', 'c'),
    ],
    'cmd-declined': [
      exec('c_several', `try { ${run('git push')} } catch {} text(${run('ls')});`),
      declined('git push', 'exec command rejected by user'), done('c_several', 'a'),
      exec('c_guardian', `try { ${run('rm a')} } catch {} text(${run('ls')});`),
      declined('rm a', 'This action was rejected due to unacceptable risk.\nReason: Not asked for.'), done('c_guardian', 'a'),
      exec('c_own', printOutput('npm publish')), declined('npm publish', 'exec command rejected by user'), done('c_own', 'exec command rejected by user'),
    ],
    'cmd-user-shell': [
      ran('ls u', 'u', 1, { source: 'user_shell' }),
      exec('c_own', printOutput('ls')), ran('ls', 'no', 1, { source: 'user_shell' }), done('c_own', 'a'),
      exec('c_loop', 'for (const c of cmds) text(await tools.exec_command({cmd:c}));'), ran('ls u', 'u', 1, { source: 'user_shell' }), done('c_loop', 'all'),
    ],
    'cmd-interaction': [
      exec('c_start', printResult('npm test')), done('c_start', unfinished(123, 'begin')),
      exec('c_poll', poll(123)), ran('npm test', 'begin', 0, { source: 'unified_exec_interaction', process_id: '123' }), done('c_poll', 'begin'),
      exec('c_poll_again', poll(123)), ran('npm test', 'begin\n1 failed', 1, { process_id: '123' }), done('c_poll_again', '1 failed'),
    ],
    'cmd-direct-failed': [
      shell('c1', 'make'), ran('make', 'no rule', 2, { id: 'c1' }), callOut('c1', 'no rule'),
    ],
    'cmd-direct': [
      shell('c_ok', 'ls'), ran('ls', 'a', 0, { id: 'c_ok' }), callOut('c_ok', 'Chunk ID: a\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\na'),
      exec('c_bg', 'for (const c of cmds) text(await tools.exec_command({cmd:c}));'), yielded('c_bg', '7'),
      shell('c_bad', 'make'), ran('make', 'no rule', 2, { id: 'c_bad' }), callOut('c_bad', 'Chunk ID: a\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nno rule'),
      wait('w1', '7'), waited('w1'),
    ],
    'cmd-skill': [
      exec('c1', `text(${run('cat /w/skills/cmd-demo/SKILL.md')}); text(${run('ls')});`),
      ran('cat /w/skills/cmd-demo/SKILL.md', 'demo'), ran('ls', 'a'), done('c1', 'all'),
    ],
    'cmd-malformed': [
      exec('c_own', printOutput('ls')),
      ...[undefined, null, [], 'ls', 7, {}, [null], ['zsh', '-lc', 7]].map((command) => ran('', 'no', 1, { command })),
      completed({ type: 'CommandExecution' }),
      ran('ls', 'a', 0, { exit_code: undefined, process_id: 7 }), done('c_own', 'a'),
      exec('c_loop', 'for (const c of cmds) text(await tools.exec_command({cmd:c}));'),
      ran('pwd', '', 0, { aggregated_output: { text: 'no' }, exit_code: '1', process_id: null, source: 5 }), ran('false', 'x', 1), done('c_loop', 'all'),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'still here' }] } },
    ],
  };

  beforeAll(() => indexSessions('11', '/tmp/codexcmd', sessions));

  type Row = [id: string, name: string, command: unknown, text: string | undefined, isError: boolean];
  const shown = async (id: string): Promise<Row[]> =>
    (await toolsOf(id)).map((b) => [
      b.id, b.name, b.name === 'Bash' ? b.input.command : undefined, b.result?.content[0]?.text, !!b.result?.isError,
    ]);
  const bash = (id: string, command: string, text: string, isError = false): Row => [id, 'Bash', command, text, isError];
  const raw = (id: string, printed: string): Row => [
    id, 'exec', undefined, `Script completed\nWall time 0.1 seconds\nOutput:\n${printed}`, false,
  ];
  const counted = async (id: string): Promise<unknown> => {
    const [row] = await queryRows(
      await getConnection(),
      `SELECT sum(tool_error_count) AS errors, string_agg(NULLIF(tool_names, ''), ',' ORDER BY ts) AS tools FROM events WHERE session_id = '${id}'`,
    );
    const session = (await get('/api/sessions?limit=500')).json().find((s: { id: string }) => s.id === id);
    return { calls: session.toolCallCount, errors: Number(row!.errors), tools: row!.tools };
  };

  describe.each(['cmd-forms', 'cmd-forms-recorded'])('a script with one fixed command (%s)', (id) => {
    it.each(forms.map((form, i) => [form[0], i] as const))('is that command, with what it printed: %s', async (_name, i) => {
      const [, , command, , text] = forms[i]!;
      expect((await shown(id)).filter(([id]) => id.split('#')[0] === `c${i}`)).toEqual([bash(`c${i}`, command, text)]);
    });
  });

  it('reads an output that is a string', async () => {
    expect(await shown('cmd-text-output')).toEqual([bash('c1', 'ls x', 'a')]);
  });

  it('makes a recorded exit code other than 0 an error, whatever the command', async () => {
    expect(await shown('cmd-exit-recorded')).toEqual([
      bash('c_output', 'grep a x', 'Exit code: 1\n', true),
      bash('c_result', 'make', 'Exit code: 2\nno rule', true),
      bash('c_ok', 'ls', 'a'),
    ]);
    expect(await counted('cmd-exit-recorded')).toEqual({ calls: 3, errors: 2, tools: 'Bash,Bash,Bash' });
  });

  it('reads the exit code from a printed result when there is no record', async () => {
    expect(await shown('cmd-exit-printed')).toEqual([
      bash('c_result', 'make', 'Exit code: 2\nno rule', true),
      bash('c_json', 'grep a x', 'Exit code: 1\n', true),
      bash('c_direct', 'false', 'Exit code: 1\n', true),
      bash('c_untold', 'make', 'no rule'),
    ]);
    expect(await counted('cmd-exit-printed')).toMatchObject({ calls: 4, errors: 3 });
  });

  it('takes no exit code from a printed output that only looks like a result', async () => {
    const text = result('old', 1);
    expect(await shown('cmd-exit-lookalike')).toEqual(['c_output', 'c_direct', 'c_recorded'].map((id) => bash(id, 'cat old.json', text)));
    expect(await counted('cmd-exit-lookalike')).toMatchObject({ errors: 0 });
  });

  it('tells the exit code of a command whose script then failed', async () => {
    const [id, name, command, text, isError] = (await shown('cmd-script-failed'))[0]!;
    expect([id, name, command, isError]).toEqual(['c1', 'Bash', 'make', true]);
    expect(text).toMatch(/^Exit code: 2\n/);
  });

  it.each(rawScripts)('keeps any other script, with its recorded commands beside it: %s', async (name, _script, commands) => {
    expect(await shown(`cmd-raw-${name}`)).toEqual([
      raw('c1', 'all'),
      ...commands.map((c, i) => (i === 0 ? bash('c1#0', c, 'out 0') : bash(`c1#${i}`, c, `Exit code: ${i}\nout ${i}`, true))),
    ]);
    expect(await counted(`cmd-raw-${name}`)).toMatchObject({ calls: commands.length + 1, errors: commands.length - 1 });
    expect(await shown(`cmd-raw-${name}-unrecorded`)).toEqual([raw('c1', 'all')]);
  });

  it('numbers commands and file edits of a script together, in the order of the records', async () => {
    const tools = await toolsOf('cmd-with-edits');
    expect(tools.map((b) => [b.id, b.name, b.input.command ?? b.input.file_path, !!b.result?.isError])).toEqual([
      ['c1', 'exec', undefined, false],
      ['c1#0', 'MultiEdit', '/w/a.ts', false],
      ['c1#1', 'Bash', 'ls', false],
      ['c1#2', 'Bash', 'false', true],
      ['c1#3', 'MultiEdit', '/w/b.ts', false],
    ]);
  });

  it('gives a command that ends after its script to that script, by its process id', async () => {
    expect(await shown('cmd-late-session-id')).toEqual([
      bash('c_start', 'npm test', 'Exit code: 1\nbegin\n1 failed', true), raw('c_poll', result('1 failed', 1)),
    ]);
    expect(await counted('cmd-late-session-id')).toMatchObject({ calls: 2, errors: 1 });
    expect(await shown('cmd-late-of-several')).toEqual([
      raw('c_start', `${result('a', 0)}\n${unfinished(123, 'begin')}`),
      bash('c_start#0', 'ls', 'a'), bash('c_start#1', 'npm test', 'Exit code: 1\nbegin\n1 failed', true),
      bash('c_ls', 'pwd', '/w'),
    ]);
  });

  it('gives a command that ends after its script to that script, when no process id was printed', async () => {
    const late = bash('c_start', 'npm test', 'Exit code: 1\nbegin\n1 failed', true);
    expect(await shown('cmd-late-text')).toEqual([late, raw('c_poll', '1 failed')]);
    expect(await shown('cmd-late-alone')).toEqual([late]);
  });

  it.each(['poll', 'command'])('gives a late command to the script with several commands that names it, not to the one that runs then (%s)', async (name) => {
    const tools = await shown(`cmd-late-named-${name}`);
    expect(tools.slice(0, 3)).toEqual([
      raw('c_start', 'a begin'), bash('c_start#0', 'ls', 'a'), bash('c_start#1', 'npm test', 'Exit code: 1\nbegin\n1 failed', true),
    ]);
    expect(tools.slice(3).map(([id, , , , isError]) => [id, isError])).toEqual([['c_next', false]]);
  });

  it('gives a command to its script in the background, while another script runs', async () => {
    expect((await shown('cmd-late-cell')).filter(([, name]) => name !== 'wait')).toEqual([
      bash('c_start', 'npm test', 'Exit code: 1\n1 failed', true), bash('c_ls', 'ls', 'a'),
    ]);
    expect(await counted('cmd-late-cell')).toMatchObject({ calls: 3, errors: 1 });
  });

  it('reads the exit code of a background script from the result that a later wait returns', async () => {
    const tools = await shown('cmd-wait-printed');
    expect(tools[0]).toEqual(bash('c_result', 'make', 'Exit code: 1\nbad', true));
    expect(tools.map(([id, , , , isError]) => [id, isError])).toEqual([['c_result', true], ['w1', false], ['c_output', false], ['w2', false]]);
    expect(await counted('cmd-wait-printed')).toMatchObject({ calls: 4, errors: 1 });
  });

  it('gives each command to the one of several running scripts that names it', async () => {
    expect((await shown('cmd-parallel-named')).filter(([, name]) => name === 'Bash')).toEqual([
      bash('c_single#0', "echo it's", "it's"), bash('c_single#1', 'ls a', 'a'),
      bash('c_template#0', 'ls b', 'Exit code: 1\nno b', true), bash('c_template#1', 'cat "b"\nls', 'b'),
      bash('c_last#0', 'ls a/x', 'ax'), bash('c_last#1', 'ls b/x', 'bx'),
    ]);
  });

  it('gives a process id that is used again to the later command', async () => {
    const tools = await shown('cmd-reused-process-id');
    expect(tools.map(([id, , command, , isError]) => [id, command, isError])).toEqual([['c_bg', 'npm test', false], ['c_later', 'make', true]]);
    expect(tools[1]).toEqual(bash('c_later', 'make', 'Exit code: 2\nno rule', true));
  });

  it('takes no process id from the output of a command that has ended', async () => {
    expect(await shown('cmd-printed-session-id')).toEqual([
      bash('c_cat', 'cat old.json', '{"session_id":123}'), bash('c_make', 'make', 'Exit code: 2\nno rule', true),
    ]);
  });

  it('gives a repeated command to the script that runs it, not to an older call without a record', async () => {
    expect(await shown('cmd-repeated')).toEqual([
      bash('c_old', 'git status', 'clean'),
      raw('c_new', 'all'), bash('c_new#0', 'git status', 'Exit code: 128\nbroken', true), bash('c_new#1', 'git diff', ''),
    ]);
  });

  it('gives a repeated command to the script that runs it beside another one, and keeps the older result', async () => {
    expect(await shown('cmd-repeated-parallel')).toEqual([
      bash('c_old', 'npm test', 'passed'),
      raw('c_new', 'all'), bash('c_new#0', 'git status', 'clean'), bash('c_new#1', 'npm test', 'Exit code: 1\n1 failed', true),
    ]);
  });

  it('gives each of several parallel scripts its own record', async () => {
    expect(await shown('cmd-parallel')).toEqual([
      bash('c_a', 'ls a', 'a'), bash('c_b', 'ls b', 'Exit code: 1\nno b', true), raw('c_c', 'c'), bash('c_c#0', 'ls c', 'c'),
    ]);
  });

  it('shows the refusal of a declined command as an error without an exit code', async () => {
    const byUser = 'exec command rejected by user';
    const tools = (await shown('cmd-declined')).filter(([, name]) => name === 'Bash');
    expect(tools).toEqual([
      bash('c_several#0', 'git push', byUser, true),
      bash('c_guardian#0', 'rm a', 'This action was rejected due to unacceptable risk.\nReason: Not asked for.', true),
      bash('c_own', 'npm publish', byUser, true),
    ]);
  });

  it('reads who declined a recorded command', async () => {
    const { connectors } = await import('../src/connectors/registry.js');
    const codex = connectors.find((c) => c.id === 'codex')!;
    const rows = await queryRows(
      await getConnection(),
      `SELECT ${codex.refusalKindSql!('tool_error_text')} AS kind FROM events
       WHERE session_id = 'cmd-declined' AND tool_error_count > 0 ORDER BY ts`,
    );
    expect(rows.map((r) => r.kind)).toEqual(['user', 'auto review', 'user']);
  });

  it('leaves out the commands that the user ran', async () => {
    expect(await shown('cmd-user-shell')).toEqual([bash('c_own', 'ls', 'a'), raw('c_loop', 'all')]);
  });

  it('leaves out the input for a running command, whose own record still counts', async () => {
    expect(await shown('cmd-interaction')).toEqual([
      bash('c_start', 'npm test', 'Exit code: 1\nbegin\n1 failed', true), raw('c_poll', 'begin'), raw('c_poll_again', '1 failed'),
    ]);
  });

  it('makes a direct command an error when only its record tells that it failed', async () => {
    const tools = await shown('cmd-direct-failed');
    expect(tools.map(([id, name, command, , isError]) => [id, name, command, isError])).toEqual([['c1', 'Bash', 'make', true]]);
    expect(tools[0]![3]).toContain('no rule');
    expect(await counted('cmd-direct-failed')).toMatchObject({ calls: 1, errors: 1 });
  });

  it('shows and counts a direct command with its record once, also while a script runs', async () => {
    const tools = (await toolsOf('cmd-direct')).filter((b) => b.name !== 'wait');
    expect(tools.map((b) => [b.id, b.name, !!b.result?.isError])).toEqual([
      ['c_ok', 'Bash', false], ['c_bg', 'exec', false], ['c_bad', 'Bash', true],
    ]);
    expect(await counted('cmd-direct')).toEqual({ calls: 4, errors: 1, tools: 'Bash,exec,Bash,wait' });
  });

  it('counts a skill file that a script with several commands reads as one use', async () => {
    const { rows } = (await get('/api/analytics/tools?kind=skill')).json() as { rows: { tool: string; count: number }[] };
    expect(rows.filter((r) => r.tool === 'cmd-demo').map((r) => r.count)).toEqual([1]);
  });

  it('ignores malformed records and keeps the rest of the session', async () => {
    expect(await shown('cmd-malformed')).toEqual([
      bash('c_own', 'ls', 'a'), raw('c_loop', 'all'), bash('c_loop#0', 'pwd', ''), bash('c_loop#1', 'false', 'Exit code: 1\nx', true),
    ]);
    expect((await get('/api/sessions/cmd-malformed')).body).toContain('still here');
  });

  // A pattern that backtracks over the spaces needs seconds.
  it('reads a script with very many spaces after the command fast', async () => {
    const { nestedCommand } = await import('../src/connectors/codex/scripts.js');
    const begin = performance.now();
    expect(nestedCommand(`const r = ${run('ls')}${' '.repeat(50_000)}`)?.command).toBe('ls');
    expect(performance.now() - begin).toBeLessThan(500);
  });
});
