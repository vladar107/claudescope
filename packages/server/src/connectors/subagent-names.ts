export function subagentNamesCsv(
  blocks: ReadonlyArray<{ type: string; name?: string; input?: unknown }>,
): string {
  const names: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'tool_use' || (b.name !== 'Task' && b.name !== 'Agent')) continue;
    const type = (b.input as { subagent_type?: unknown } | null | undefined)?.subagent_type;
    if (typeof type === 'string' && type !== '' && !type.includes(',')) names.push(type);
  }
  return names.join(',');
}
