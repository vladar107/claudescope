/**
 * Collapses a failed tool result into a signature, so the same failure seen
 * with different paths, line numbers, ids or timings counts as one finding.
 *
 * A result body is often a whole build log, so the signature is ONE line: the
 * last line that reads like an error (the exception, the `error:` line), or the
 * last non-empty line when none does. That is the line the history skill tells
 * agents to search for, for the same reason: everything before it is noise
 * that makes each failure unique.
 */

import { redactText } from '@claudescope/shared';

const ERROR_LINE_RE =
  /(?:error|exception)\b|\b(?:fail(?:ed|ure)?|fatal|panic|denied|not found|no such|cannot|can't|unable|invalid|refused|timed? ?out)\b/i;
/** A line that announces an error without saying which one. */
const HEADER_RE = /^(?:traceback \(most recent call last\):|error:?|stack trace:?)$/i;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MAX_LINE = 200;

/** The line of a result body a signature is built from; `null` for an empty body. */
export function errorLine(body: string): string | null {
  const lines = body
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (ERROR_LINE_RE.test(lines[i]!) && !HEADER_RE.test(lines[i]!)) return lines[i]!.slice(0, MAX_LINE);
  }
  return lines[lines.length - 1]!.slice(0, MAX_LINE);
}

/**
 * The grouping key of an error line: variable parts replaced by placeholders,
 * case and whitespace folded. Order matters: ids and paths go before bare
 * numbers, or a path's digits would be replaced first and the path would no
 * longer match as one token.
 */
export function errorSignature(line: string): string {
  return line
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/(?:[A-Za-z]:)?(?:~|\.{1,2})?(?:[\\/][^\s:'"`()\]]+){2,}/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+(?:\.\d+)*/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** The line as a reader sees it in the report: redacted, clipped. */
export function displayLine(line: string): string {
  const red = redactText(line);
  return red.length > 140 ? `${red.slice(0, 139)}…` : red;
}
