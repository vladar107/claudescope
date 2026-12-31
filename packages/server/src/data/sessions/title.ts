import { cutRedacted, redactCredentials } from '@claudescope/shared';
import { INTERRUPT_PREFIX } from '../agents/capabilities.js';

export const TITLE_MAX_LENGTH = 80;

const ELLIPSIS = '…';

const SOURCE_LENGTH = 4096;
// The text after the source shows whether a credential at its end is whole. A long JSON Web Token has some 8,000 characters.
export const SOURCE_READ_LENGTH = SOURCE_LENGTH + 12_288;

const COMPLETE_SYNTHETIC_TURN = [
  /^<command-name>[\s\S]*?<\/command-name>(?:\s*<command-message>[\s\S]*?<\/command-message>)?(?:\s*<command-args>[\s\S]*?<\/command-args>)?$/i,
  /^<(command-message|command-args|task-notification|system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|bash-input)>[\s\S]*?<\/\1>$/i,
  /^<bash-stdout>[\s\S]*?<\/bash-stdout>(?:\s*<bash-stderr>[\s\S]*?<\/bash-stderr>)?$/i,
  /^<bash-stderr>[\s\S]*?<\/bash-stderr>(?:\s*<bash-stdout>[\s\S]*?<\/bash-stdout>)?$/i,
];

export function isSyntheticTurn(raw: string): boolean {
  const text = raw.trim();
  return COMPLETE_SYNTHETIC_TURN.some((pattern) => pattern.test(text));
}

const INJECTED_LINE = [
  /^# AGENTS\.md instructions(?: for .+)?$/i,
  /^#{1,6}\s*\S.*\b(instructions?|guidelines?)\b.*\bfor\b/i,
  /^<\/?[a-z][\w-]*>?$/i,
  /^<(system|system-reminder|instructions?|context|user[_-]instructions?)\b/i,
  /^(system reminder|caveat|important):/i,
];

function isProse(line: string): boolean {
  if (line.length === 0) return false;
  if (INJECTED_LINE.some((re) => re.test(line))) return false;
  return /[A-Za-z0-9]/.test(stripTags(line));
}

function stripTags(line: string): string {
  return line.replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?>/gi, ' ');
}

function stripMarkdown(line: string): string {
  let s = line.replace(/^\s*#{1,6}\s+/, '');
  s = s.replace(/^\s*>+\s*/, '');
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
  s = s.replace(/^[*_~`]+/, '').replace(/[*_~`]+$/, '');
  return s.trim();
}

export function cleanFallbackTitle(raw: string | null | undefined): string {
  if (!raw) return '';

  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const chosen =
    lines.find((l) => isProse(l)) ?? lines.find((l) => l.length > 0) ?? '';

  const text = redactCredentials(stripMarkdown(stripTags(chosen)).replace(/\s+/g, ' ').trim());
  if (text.length === 0) return '';

  if (text.length <= TITLE_MAX_LENGTH) return text;
  return cutRedacted(text, TITLE_MAX_LENGTH - ELLIPSIS.length).trimEnd() + ELLIPSIS;
}

// Hiding what stands before the end of a cut text can move that end into the title.
function dropCutCredential(cut: string): string {
  const words = cut.replace(/(?<!\S)\S+$/, '');
  const key = words.lastIndexOf('-----BEGIN ');
  return key < 0 || /-----END [^-]*PRIVATE KEY-----/.test(words.slice(key)) ? words : words.slice(0, key);
}

export function cleanFallbackTitleCandidate(raw: string | null | undefined): string {
  if (!raw) return '';
  const read = raw.length < SOURCE_READ_LENGTH ? raw : dropCutCredential(raw);
  const source = cutRedacted(redactCredentials(read), SOURCE_LENGTH);
  if (isSyntheticTurn(source) || source.trimStart().startsWith(INTERRUPT_PREFIX)) return '';
  return cleanFallbackTitle(source);
}
