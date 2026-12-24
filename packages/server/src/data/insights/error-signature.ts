import { redactText } from '@claudescope/shared';

const ERROR_LINE_RE =
  /(?:error|exception)\b|\b(?:fail(?:ed|ure)?|fatal|panic|denied|not found|no such|no matches found|does(?: not|n't) exist|cannot|can't|could(?: not|n't)|unable|invalid|(?:econn)?refused|timed? ?out)\b/i;
const HEADER_RE = /^(?:traceback \(most recent call last\):|error:?|fail(?:ed|ure)?:?|stack trace:?)$/i;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MAX_LINE = 200;

export function errorLine(body: string): string | null {
  const lines = body
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (ERROR_LINE_RE.test(lines[i]!) && !HEADER_RE.test(lines[i]!)) return lines[i]!.slice(0, MAX_LINE);
  }
  return null;
}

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

export function displayLine(line: string): string {
  const red = redactText(line);
  return red.length > 140 ? `${red.slice(0, 139)}…` : red;
}
