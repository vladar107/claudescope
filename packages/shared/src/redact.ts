import { redactSecrets } from './secrets.js';

const HOME_RE = /(?:\/Users|\/home|[A-Za-z]:[\\/]Users)[\\/][^/\\\s"'`)]+/g;

// Wider than what the secret scan reports: an export hides more, also what only looks like a key.
const WIDE_RES: [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{16,}/g, '«redacted-key»'],
  [/(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}/g, '«redacted-token»'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '«redacted-token»'],
  [/AKIA[0-9A-Z]{16}/g, '«redacted-aws-key»'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, '«redacted-slack-token»'],
  [/Bearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer «redacted»'],
];

// Not one pattern for both ends: many headers without an end would each read the rest of the text.
function redactPrivateKeys(text: string): string {
  const header = /-----BEGIN [^-]*PRIVATE KEY-----/g;
  const footer = /-----END [^-]*PRIVATE KEY-----/g;
  let out = '';
  let from = 0;
  for (let start = header.exec(text); start; start = header.exec(text)) {
    footer.lastIndex = header.lastIndex;
    if (!footer.test(text)) break;
    out += `${text.slice(from, start.index)}«redacted-private-key»`;
    from = footer.lastIndex;
    header.lastIndex = from;
  }
  return out + text.slice(from);
}

/**
 * Hides what `redactText` hides, but leaves home paths and what only looks like a key, such as "task-list-of-the-day".
 * For a text that is redacted again later: no rest of a credential is left that `redactText` would not find.
 */
export function redactCredentials(text: string): string {
  let out = text;
  for (const [re, marker] of WIDE_RES) {
    out = out.replace(re, (match: string, at: number, whole: string) => {
      // The patterns look at up to two characters before a key.
      const inPlace = whole.slice(Math.max(0, at - 2), at + match.length);
      return redactSecrets(inPlace) === inPlace ? match : marker;
    });
  }
  return redactSecrets(redactPrivateKeys(out));
}

/** Cuts the result of `redactCredentials`, and hides what only looks like a key if the cut goes through it. */
export function cutRedacted(text: string, length: number): string {
  let out = text;
  for (const [re, marker] of WIDE_RES) {
    for (const { 0: match, index } of out.matchAll(re)) {
      if (index >= length || index + match.length <= length) continue;
      out = out.slice(0, index) + marker;
      break;
    }
  }
  return out.slice(0, length);
}

export function redactText(text: string): string {
  let out = text;
  for (const [re, marker] of WIDE_RES) out = out.replace(re, marker);
  return redactSecrets(redactPrivateKeys(out)).replace(HOME_RE, '~');
}
