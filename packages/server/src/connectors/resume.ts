import type { ResumeInfo } from '@claudescope/shared';
import type { AgentConnector } from './types.js';

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shQuote(s: string): string {
  if (s === '') return "''";
  if (SHELL_SAFE.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function quoteArgv(argv: string[]): string {
  return argv.map(shQuote).join(' ');
}

export function displayCommand(cwd: string, argv: string[]): string {
  return `cd ${shQuote(cwd)} && ${quoteArgv(argv)}`;
}

export function buildResumeInfo(
  connector: AgentConnector,
  sessionId: string,
  cwd: string | null,
): ResumeInfo | undefined {
  if (!cwd) return undefined;
  const spec = connector.resumeSpec?.(sessionId);
  if (!spec) return undefined;
  const info: ResumeInfo = {
    cwd,
    resumeCommand: displayCommand(cwd, spec.resumeArgv),
  };
  if (spec.forkArgv) info.forkCommand = displayCommand(cwd, spec.forkArgv);
  return info;
}
