import type { McpServerEntry } from './types.js';

/**
 * Comma-joined canonical tool names of a message's `tool_use` blocks, in order
 * (empty string when there are none). Stored in the `events.tool_names` column
 * to power the tool-usage breakdown — mirrors how `sessions.models` joins a list
 * into a VARCHAR. Tool names never contain commas, so the join is unambiguous.
 */
export function toolNamesCsv(
  blocks: ReadonlyArray<{ type: string; name?: string }>,
): string {
  return blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => b.name ?? '')
    .filter((n) => n !== '')
    .join(',');
}

/**
 * Comma-joined names of the calls the row's wrapper blocks made (a Codex
 * `exec` script's MCP calls, a FreeHand `freehand mcp call` command), as
 * `nested(block)` names them, in block order. Stored in
 * `events.nested_tool_names`, apart from `tool_names`, which holds exactly one
 * entry per `tool_use` block and is what tool-call counts read.
 */
export function nestedToolNamesCsv<B extends { type: string }>(
  blocks: ReadonlyArray<B>,
  nested: (block: B) => readonly string[] | undefined,
): string {
  return blocks
    .filter((b) => b.type === 'tool_use')
    .flatMap((b) => nested(b) ?? [])
    .join(',');
}

/** A server or tool name as a tool-name segment: anything outside `[A-Za-z0-9_-]` becomes `_`, as Codex does. */
const mcpSegment = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

/**
 * `mcp__<server>__<tool>`: how the Codex, Copilot and FreeHand normalizers name
 * an MCP call in `tool_names` (a direct call) or `nested_tool_names` (one a
 * wrapper made), so {@link mcpToolPrefix} attributes it.
 */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${mcpSegment(server)}__${mcpSegment(tool)}`;
}

/** The prefix of every call {@link mcpToolName} names for `server`. */
export function mcpToolPrefix(server: McpServerEntry): string {
  return `mcp__${mcpSegment(server.name)}__`;
}
