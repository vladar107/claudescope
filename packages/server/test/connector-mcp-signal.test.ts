/**
 * Fitness function for the MCP-invocation signal contract.
 *
 * `unused-mcp` credits a call to a configured server when one of the row's
 * `tool_names` entries starts with the connector's `mcpToolPrefix(server)`.
 * Nothing in a connector's own test sees the two halves drift apart: a
 * normalizer that stops naming the server, or a prefix hook that reduces the
 * server name differently, silently turns every configured server into
 * "never called". So every declared connector with a TypeScript normalizer
 * runs a fixture holding ONE call on a server whose name needs reducing
 * (`team.docs`), and the detector's own attribution must credit it.
 * Claude Code derives `tool_names` in SQL, so only its declaration is checked
 * (`connector-harness-config.test.ts`).
 *
 * The rest pins the shapes a wrapper call takes, where a miss or a double
 * count is easy: Codex `exec` scripts versus namespaced calls, Copilot's
 * legacy server names, and FreeHand's `freehand mcp call` command lines. A
 * wrapper's MCP calls go to `nested_tool_names`, never `tool_names`, which
 * tool-call counts read one entry per block.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalRow } from '../src/connectors/canonical.js';
import { connectors } from '../src/connectors/registry.js';
import type { McpServerEntry } from '../src/connectors/types.js';
import { connectorsWithMcpInvocationSignal } from '../src/data/agent-capabilities.js';
import { callsPerServer } from '../src/data/insights/unused-mcp.js';
import { at } from './helpers.js';
import { rollout } from './connector-fixtures/codex.js';
import { session as copilotSession } from './connector-fixtures/copilot.js';
import { bashSession } from './connector-fixtures/freehand.js';
import { MCP_SERVER, MCP_TOOL, SIGNAL_FIXTURES } from './connector-fixtures/index.js';

const server = (name: string): McpServerEntry => ({ name, transport: 'stdio', scope: 'user', sourcePath: '/cfg' });

const csv = (v: string | undefined): string[] => (v ? v.split(',') : []);
/** Every `tool_names` entry of the rows, in order. */
const toolNames = (rows: CanonicalRow[]): string[] => rows.flatMap((r) => csv(r.tool_names));
/** Every `nested_tool_names` entry of the rows, in order. */
const nestedNames = (rows: CanonicalRow[]): string[] => rows.flatMap((r) => csv(r.nested_tool_names));

/** Calls per configured server, counted the way `unused-mcp` counts them. */
function credited(id: string, rows: CanonicalRow[], names: string[]): Record<string, number> {
  const c = connectors.find((x) => x.id === id)!;
  const counts = new Map<string, number>();
  for (const t of [...toolNames(rows), ...nestedNames(rows)]) counts.set(t, (counts.get(t) ?? 0) + 1);
  const per = callsPerServer(names.map(server), c.mcpToolPrefix!.bind(c), counts);
  return Object.fromEntries([...per].map(([s, n]) => [s.name, n]));
}

const DECLARED = connectorsWithMcpInvocationSignal().filter((id) => id in SIGNAL_FIXTURES).sort();
const rowsByConnector = new Map<string, CanonicalRow[]>();

beforeAll(async () => {
  for (const id of DECLARED) {
    const fixture = SIGNAL_FIXTURES[id]!.mcpCall;
    if (fixture) rowsByConnector.set(id, await fixture());
  }
});

describe('connectors that declare an MCP-invocation signal', () => {
  it('have an mcpCall fixture exactly when declared', () => {
    const withFixture = Object.entries(SIGNAL_FIXTURES).filter(([, f]) => f.mcpCall).map(([id]) => id).sort();
    expect(withFixture).toEqual(DECLARED);
  });

  it.each(DECLARED)('credits the one call to its configured server (%s)', (id) => {
    expect(credited(id, rowsByConnector.get(id)!, [MCP_SERVER, 'team', 'other'])).toEqual({
      [MCP_SERVER]: 1,
      team: 0,
      other: 0,
    });
  });
});

describe('Codex', () => {
  const head = (id: string) => [
    { type: 'session_meta', timestamp: at(0), payload: { id, cwd: '/tmp/mcpproj' } },
    { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
  ];

  it('names a namespaced call by its server and counts its McpToolCall item once', async () => {
    const rows = await rollout('019f9999-aaaa-7bbb-8ccc-000000000031', [
      ...head('codex-mcp-ns'),
      { type: 'response_item', timestamp: at(3), payload: { type: 'function_call', namespace: 'mcp__team_docs', name: MCP_TOOL, arguments: '{"q":"x"}', call_id: 'c1' } },
      { type: 'event_msg', timestamp: at(4), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'c1', server: MCP_SERVER, tool: MCP_TOOL } } },
      { type: 'response_item', timestamp: at(5), payload: { type: 'function_call_output', call_id: 'c1', output: 'found' } },
    ]);
    expect(toolNames(rows)).toEqual([`mcp__team_docs__${MCP_TOOL}`]);
    expect(nestedNames(rows)).toEqual([]);
  });

  it('keeps the exec block and records each MCP call its script made beside it', async () => {
    const rows = await rollout('019f9999-aaaa-7bbb-8ccc-000000000032', [
      ...head('codex-mcp-exec'),
      { type: 'response_item', timestamp: at(3), payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'await tools.mcp__a__x(); await tools.mcp__b__y();' } },
      { type: 'event_msg', timestamp: at(4), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-1', server: 'a', tool: 'x' } } },
      { type: 'event_msg', timestamp: at(5), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-2', server: 'b', tool: 'github.fetch_pr' } } },
      { type: 'response_item', timestamp: at(6), payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Script completed\nOutput:\nok' } },
      { type: 'event_msg', timestamp: at(7), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-3', server: 'stray', tool: 'z' } } },
    ]);
    expect(toolNames(rows)).toEqual(['exec']);
    expect(nestedNames(rows)).toEqual(['mcp__a__x', 'mcp__b__github_fetch_pr']);
  });

  it('credits a yielded script\'s MCP calls that land after its exec output, until its cell finishes', async () => {
    const rows = await rollout('019f9999-aaaa-7bbb-8ccc-000000000033', [
      ...head('codex-mcp-yield'),
      { type: 'response_item', timestamp: at(3), payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'await Promise.all([tools.mcp__a__x(), tools.mcp__a__y()]);' } },
      { type: 'response_item', timestamp: at(4), payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Script running with cell ID 72\nWall time 11.0 seconds\nOutput:\n' } },
      { type: 'event_msg', timestamp: at(5), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-1', server: 'a', tool: 'x' } } },
      { type: 'response_item', timestamp: at(6), payload: { type: 'function_call', name: 'wait', arguments: '{"cell_id":"72","yield_time_ms":30000}', call_id: 'w1' } },
      { type: 'event_msg', timestamp: at(7), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-2', server: 'a', tool: 'y' } } },
      { type: 'response_item', timestamp: at(8), payload: { type: 'function_call_output', call_id: 'w1', output: 'Script completed\nWall time 23.0 seconds\nOutput:\nok' } },
      { type: 'event_msg', timestamp: at(9), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'x-3', server: 'stray', tool: 'z' } } },
    ]);
    expect(nestedNames(rows)).toEqual(['mcp__a__x', 'mcp__a__y']);
  });
});

describe('Copilot', () => {
  it('falls back to the request\'s server for a call that never started', async () => {
    const rows = await copilotSession('mcp-denied', (ev) => [
      ev('session.start', { sessionId: 'copilot-mcp-denied', context: { cwd: '/tmp/mcpproj', branch: 'main' } }),
      ev('user.message', { content: 'search' }),
      ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: '', toolRequests: [
        { toolCallId: 'call-mcp', name: 'docs-search', arguments: {}, mcpServerName: 'docs', mcpToolName: 'search' },
      ] }),
      ev('permission.completed', { toolCallId: 'call-mcp', result: { kind: 'denied-interactively-by-user' } }),
    ]);
    expect(toolNames(rows)).toEqual(['mcp__docs__search']);
  });
});

describe('FreeHand', () => {
  let n = 0;
  const namesOf = async (command: string): Promise<string[]> => {
    const rows = await bashSession(`20260801-090000-mcpc${String(n++).padStart(2, '0')}`, 'go', command, 'ok\n');
    expect(toolNames(rows)).toEqual(['Bash']);
    return nestedNames(rows);
  };

  it.each([
    ['python -m freehand mcp call docs search', ['mcp__docs__search']],
    ['/home/u/.local/bin/freehand mcp call docs search', ['mcp__docs__search']],
    ['freehand mcp call --timeout 5 "docs" \'search\' \'{}\'', ['mcp__docs__search']],
    ['echo \'{"q":1}\' | freehand mcp call docs search - && freehand mcp call notes add \'{}\'', ['mcp__docs__search', 'mcp__notes__add']],
    ['freehand mcp tools docs search', []],
    ['myfreehand mcp call docs search', []],
  ])('%s', async (command, expected) => {
    expect(await namesOf(command)).toEqual(expected);
  });
});
