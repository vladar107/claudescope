import type { ToolUseBlock } from '@claudescope/shared';
import { rec, str } from '../json.js';

export interface RecordedCommand {
  command: string;
  /** The id of the process, which Codex gives the model as the session id of a command that still runs. */
  processId: string;
  output: string;
  exitCode: number | null;
  failed: boolean;
  declined: boolean;
}

// Codex puts this line before each PowerShell command.
const POWERSHELL_PREFIX_RE = /^(?:try \{ )?\[Console\]::OutputEncoding=[^\n]*\n/;

// The user ran it, or it is only input for a command that has a record of its own.
const OTHER_SOURCES: readonly unknown[] = ['user_shell', 'unified_exec_interaction'];

/** The command of a `CommandExecution` item. Null when no call started it. */
export function recordedCommand(item: Record<string, unknown>): RecordedCommand | null {
  if (OTHER_SOURCES.includes(item.source)) return null;
  const argv = Array.isArray(item.command) ? item.command : [];
  const command = str(argv.at(-1)).replace(POWERSHELL_PREFIX_RE, '');
  if (!command) return null;
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
  return {
    command,
    processId: str(item.process_id),
    output: str(item.aggregated_output),
    exitCode,
    failed: item.status !== 'completed' || (exitCode !== null && exitCode !== 0),
    declined: item.status === 'declined',
  };
}

export const bashToolUse = (command: string, id: string): ToolUseBlock => ({
  type: 'tool_use',
  id,
  name: 'Bash',
  input: { command },
});

/** The text of a command's result. A failed one starts with its exit code, which its output does not tell. */
export const commandResultText = (output: string, exitCode: number | null): string =>
  exitCode === null || exitCode === 0 ? output : `Exit code: ${exitCode}\n${output}`;

/** What the record of a command says about its result. The text of a declined one is the refusal. */
export const recordedResult = (run: RecordedCommand): { content: string; is_error?: true } => ({
  content: commandResultText(run.output, run.declined ? null : run.exitCode),
  ...(run.failed ? { is_error: true } : {}),
});

/** The output and the exit code in a printed result of `exec_command`. Null while the command runs, or when the text was cut. */
export function printedResult(text: string): { output: string; exitCode: number } | null {
  try {
    const result = rec(JSON.parse(text));
    return typeof result.exit_code === 'number' && typeof result.output === 'string'
      ? { output: result.output, exitCode: result.exit_code }
      : null;
  } catch {
    return null;
  }
}

/** The ids of the processes that still run, from a printed result. */
export const runningProcesses = (output: string): string[] =>
  [...output.matchAll(/(?:"session_id":\s*|^Process running with session ID )(\d+)/gm)].map((m) => m[1]!);
