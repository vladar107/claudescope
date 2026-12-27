import type { McpServerEntry } from './types.js';

export function toolNamesCsv(
  blocks: ReadonlyArray<{ type: string; name?: string }>,
): string {
  return blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => b.name ?? '')
    .filter((n) => n !== '')
    .join(',');
}

export function nestedToolNamesCsv<B extends { type: string }>(
  blocks: ReadonlyArray<B>,
  nested: (block: B) => readonly string[] | undefined,
): string {
  return blocks
    .filter((b) => b.type === 'tool_use')
    .flatMap((b) => nested(b) ?? [])
    .join(',');
}

const mcpSegment = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${mcpSegment(server)}__${mcpSegment(tool)}`;
}

export function mcpToolPrefix(server: McpServerEntry): string {
  return `mcp__${mcpSegment(server.name)}__`;
}

// The tool's own arguments out of a wrapper call; a mistyped value stays under its key.
export function mcpToolInput(wrapperArgs: Record<string, unknown>, key: string): Record<string, unknown> {
  const own = wrapperArgs[key];
  return own && typeof own === 'object' && !Array.isArray(own) ? (own as Record<string, unknown>) : wrapperArgs;
}
