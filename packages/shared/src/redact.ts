const HOME_RE = /(?:\/Users|\/home|[A-Za-z]:[\\/]Users)[\\/][^/\\\s"'`)]+/g;
const SECRET_RES: [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{16,}/g, '«redacted-key»'],
  [/(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}/g, '«redacted-token»'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '«redacted-token»'],
  [/AKIA[0-9A-Z]{16}/g, '«redacted-aws-key»'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, '«redacted-slack-token»'],
  [/Bearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer «redacted»'],
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '«redacted-private-key»'],
];

export function redactText(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_RES) out = out.replace(re, rep);
  out = out.replace(HOME_RE, '~');
  return out;
}
