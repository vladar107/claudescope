export function toolErrorCount(
  blocks: ReadonlyArray<{ type: string; is_error?: boolean }>,
): number {
  return blocks.filter((b) => b.type === 'tool_result' && b.is_error === true).length;
}

export const MAX_TOOL_ERROR_TEXT = 4000;

export function toolErrorText(
  blocks: ReadonlyArray<{ type: string; is_error?: boolean; content?: unknown }>,
): string | null {
  const bodies = blocks
    .filter((b) => b.type === 'tool_result' && b.is_error === true)
    .map((b) => resultText(b.content))
    .filter((t): t is string => t !== null);
  if (bodies.length === 0) return null;
  const capped = bodies.join('\n').slice(0, MAX_TOOL_ERROR_TEXT);
  return /[\uD800-\uDBFF]$/.test(capped) ? capped.slice(0, -1) : capped;
}

/** The text of a command's result. A failed one starts with its exit code, which its output does not tell. */
export const commandResultText = (output: string, exitCode: number | null): string =>
  exitCode === null || exitCode === 0 ? output : `Exit code: ${exitCode}\n${output}`;

function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter((b): b is { type: string; text: string } =>
      (b as { type?: unknown })?.type === 'text' && typeof (b as { text?: unknown }).text === 'string',
    )
    .map((b) => b.text)
    .join('\n');
}
