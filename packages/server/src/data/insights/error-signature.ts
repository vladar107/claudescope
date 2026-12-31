import { cutRedacted, dropCutCredential, redactCredentials, redactText } from '@claudescope/shared';
import { MAX_TOOL_ERROR_TEXT } from '../../connectors/tool-errors.js';

const ERROR_LINE_RE =
  /(?:error|exception)\b|\b(?:fail(?:ed|ure)?|fatal|panic|denied|not found|no such|no matches found|does(?: not|n't) exist|cannot|can't|could(?: not|n't)|unable|invalid|(?:econn)?refused|timed? ?out)\b/i;
const HEADER_RE = /^(?:traceback \(most recent call last\):|error:?|fail(?:ed|ure)?:?|stack trace:?)$/i;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MAX_LINE = 200;

export function errorLine(body: string): string | null {
  // The index can hold one character less, as it keeps no half of a surrogate pair.
  const whole = body.length < MAX_TOOL_ERROR_TEXT - 1 ? body : dropCutCredential(body);
  const lines = whole
    .replace(ANSI_RE, '')
    // A token on the line after its scheme is found only together with it.
    .replace(/Bearer\s+(?=[A-Za-z0-9._-]{16})/g, 'Bearer ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!ERROR_LINE_RE.test(line) || HEADER_RE.test(line)) continue;
    // Redaction is slow for thousands of lines, and `displayLine` does it for a whole one.
    return line.length > MAX_LINE ? cutRedacted(redactCredentials(line), MAX_LINE) : line;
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
