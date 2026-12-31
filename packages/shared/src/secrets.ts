import type { SecretPlace } from './api/sessions.js';

export type SecretKind =
  | 'anthropic-key'
  | 'openai-key'
  | 'openrouter-key'
  | 'sk-key'
  | 'github-token'
  | 'gitlab-token'
  | 'aws-key-id'
  | 'google-key'
  | 'google-oauth-secret'
  | 'slack-token'
  | 'slack-webhook'
  | 'stripe-key'
  | 'npm-token'
  | 'pypi-token'
  | 'huggingface-token'
  | 'sendgrid-key'
  | 'digitalocean-token'
  | 'telegram-token'
  | 'private-key'
  | 'connection-string'
  | 'jwt'
  | 'bearer-token';

export const SECRET_LABELS: Record<SecretKind, string> = {
  'anthropic-key': 'Anthropic API key',
  'openai-key': 'OpenAI API key',
  'openrouter-key': 'OpenRouter API key',
  'sk-key': 'API key (sk-…)',
  'github-token': 'GitHub token',
  'gitlab-token': 'GitLab token',
  'aws-key-id': 'AWS access key ID',
  'google-key': 'Google API key',
  'google-oauth-secret': 'Google OAuth client secret',
  'slack-token': 'Slack token',
  'slack-webhook': 'Slack webhook URL',
  'stripe-key': 'Stripe live key',
  'npm-token': 'npm token',
  'pypi-token': 'PyPI token',
  'huggingface-token': 'Hugging Face token',
  'sendgrid-key': 'SendGrid API key',
  'digitalocean-token': 'DigitalOcean token',
  'telegram-token': 'Telegram bot token',
  'private-key': 'Private key',
  'connection-string': 'URL with a password',
  jwt: 'JSON Web Token',
  'bearer-token': 'Bearer token',
};

export const SECRET_PLACE_LABELS: Record<SecretPlace, string> = {
  user: 'a user turn',
  assistant: 'an assistant turn',
  tool_input: 'a tool input',
  tool_output: 'a tool output',
  other: 'a record that no message shows',
};

interface SecretPattern {
  kind: SecretKind;
  /** Must be linear in JavaScript, also on one long word. */
  source: string;
  /** What an export shows in its place. */
  marker: string;
  /** How much of the start a finding may show. The rest of the match can be the secret. */
  prefix: RegExp;
  /**
   * For RE2 (DuckDB) and a line of JSON: matches wherever `source` does. Needed when `source` looks around, or when
   * a JSON escape can hide a match. RE2 knows no lookaround, and its `\s` is not the one of JavaScript.
   */
  line?: string;
}

const SCHEMES = 'postgres|postgresql|mysql|mariadb|mongodb|mongodb\\+srv|redis|rediss|amqp|amqps|mssql|sqlserver|https?';
const URL_STOP = ' \\t\\r\\n/?#@"\'`<>';

// A password that starts like `$VAR`, `{var}`, `<password>` or `***` is a placeholder.
const urlWithPassword = (stop: string): string =>
  `(?:${SCHEMES})://[^:${URL_STOP}${stop}]{0,100}:[^${URL_STOP}${stop}{$}*%[(«•…][^${URL_STOP}${stop}]{0,199}@`;

const KEY_HEADER = '-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----';
// Between the lines of a key: also a line number, a quote, the mark of a diff or an escaped line break.
const KEY_BREAK = '(?:\\\\[nr]|[^A-Za-z/=]){1,24}';
// "task-ant-colony" holds an "sk-ant-". A JSON escape before a key ends in a letter too.
const atWordStart = (key: string): { source: string; line: string } => ({
  source: `(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))${key}`,
  line: key,
});
const JWT = 'eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}';

// The first pattern that matches takes the text, so a narrow form stands before a wide one.
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: 'anthropic-key', ...atWordStart('sk-ant-[A-Za-z0-9_-]{16,}'), marker: '«redacted-key»', prefix: /^sk-ant-/ },
  { kind: 'openai-key', ...atWordStart('sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}'), marker: '«redacted-key»', prefix: /^sk-[a-z]+-/ },
  { kind: 'openrouter-key', ...atWordStart('sk-or-v1-[a-f0-9]{32,}'), marker: '«redacted-key»', prefix: /^sk-or-v1-/ },
  { kind: 'sk-key', ...atWordStart('sk-[A-Za-z0-9]{32,}'), marker: '«redacted-key»', prefix: /^sk-/ },
  { kind: 'github-token', source: 'gh[oprsu]_[A-Za-z0-9]{20,}', marker: '«redacted-token»', prefix: /^gh._/ },
  { kind: 'github-token', source: 'github_pat_[A-Za-z0-9_]{20,}', marker: '«redacted-token»', prefix: /^github_pat_/ },
  { kind: 'gitlab-token', source: 'glpat-[A-Za-z0-9_-]{20,}', marker: '«redacted-token»', prefix: /^glpat-/ },
  { kind: 'aws-key-id', source: '(?:AKIA|ASIA)[0-9A-Z]{16}', marker: '«redacted-aws-key»', prefix: /^A[KS]IA/ },
  { kind: 'google-key', source: 'AIza[0-9A-Za-z_-]{35}', marker: '«redacted-key»', prefix: /^AIza/ },
  { kind: 'google-oauth-secret', source: 'GOCSPX-[A-Za-z0-9_-]{20,}', marker: '«redacted-key»', prefix: /^GOCSPX-/ },
  { kind: 'slack-token', source: 'xox[abeprs]-[A-Za-z0-9-]{10,}', marker: '«redacted-slack-token»', prefix: /^xox.-/ },
  { kind: 'slack-token', source: 'xapp-[0-9]-[A-Za-z0-9-]{10,}', marker: '«redacted-slack-token»', prefix: /^xapp-/ },
  {
    kind: 'slack-webhook',
    source: 'hooks\\.slack\\.com/services/[A-Za-z0-9_/]{20,}',
    marker: '«redacted-slack-webhook»',
    prefix: /^hooks\.slack\.com\/services\//,
  },
  { kind: 'stripe-key', source: '[rs]k_live_[A-Za-z0-9]{16,}', marker: '«redacted-key»', prefix: /^.k_live_/ },
  { kind: 'npm-token', source: 'npm_[A-Za-z0-9]{36,}', marker: '«redacted-token»', prefix: /^npm_/ },
  { kind: 'pypi-token', source: 'pypi-AgE[A-Za-z0-9_-]{50,}', marker: '«redacted-token»', prefix: /^pypi-/ },
  { kind: 'huggingface-token', source: 'hf_[A-Za-z0-9]{30,}', marker: '«redacted-token»', prefix: /^hf_/ },
  { kind: 'sendgrid-key', source: 'SG\\.[A-Za-z0-9_-]{16,32}\\.[A-Za-z0-9_-]{16,}', marker: '«redacted-key»', prefix: /^SG\./ },
  { kind: 'digitalocean-token', source: 'do[opr]_v1_[a-f0-9]{64}', marker: '«redacted-token»', prefix: /^do._v1_/ },
  {
    kind: 'telegram-token',
    source: '(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}',
    marker: '«redacted-token»',
    prefix: /^(?=[0-9])/,
    line: '[0-9]{8,10}:AA[A-Za-z0-9_-]{33}',
  },
  {
    kind: 'private-key',
    // Without its end, which `head` cuts off, and only with a body: code that strips the first line names it too.
    source: `${KEY_HEADER}(?:${KEY_BREAK}[A-Z][A-Za-z-]{2,20}: [^\\n\\\\]{1,200}){0,4}${KEY_BREAK}[A-Za-z0-9+/=]{40,20000}(?:${KEY_BREAK}[A-Za-z0-9+/=]{16,200}){0,500}`,
    marker: '«redacted-private-key»',
    prefix: new RegExp(`^${KEY_HEADER}`),
    line: KEY_HEADER,
  },
  {
    kind: 'connection-string',
    source: `${urlWithPassword('\\\\')}(?=[A-Za-z0-9[])`,
    line: urlWithPassword(''),
    marker: '«redacted-credentials»@',
    prefix: /^[a-z+]+:\/\//,
  },
  {
    kind: 'jwt',
    // From the start of a word only, or a long one that repeats "eyJ" is read again from each of them.
    source: `(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nrt]))${JWT}`,
    marker: '«redacted-token»',
    prefix: /^eyJ/,
    line: JWT,
  },
  {
    kind: 'bearer-token',
    source: 'Bearer[ \\t\\r\\n]{1,20}[A-Za-z0-9._-]{16,}',
    marker: 'Bearer «redacted»',
    prefix: /^Bearer/,
    line: 'Bearer(?:[ \\t\\r\\n]|\\\\[trn]){1,20}[A-Za-z0-9._-]{16,}',
  },
];

const COMPILED = SECRET_PATTERNS.map((p) => ({ ...p, re: new RegExp(p.source, 'g') }));

export function redactSecrets(text: string): string {
  let out = text;
  for (const { re, marker } of COMPILED) out = out.replace(re, marker);
  return out;
}

export interface FoundSecret {
  kind: SecretKind;
  /** The start that names the format, and the last characters when they are a small part of the whole. */
  masked: string;
}

const MIN_CHARS_FOR_TAIL = 16;
const TAIL_CHARS = 4;
// Their end is a host name or a fixed line.
const NO_TAIL: ReadonlySet<SecretKind> = new Set(['private-key', 'connection-string']);

function mask(kind: SecretKind, value: string, prefix: RegExp): string {
  const start = prefix.exec(value)?.[0] ?? '';
  const tail = value.length - start.length >= MIN_CHARS_FOR_TAIL && !NO_TAIL.has(kind) ? value.slice(-TAIL_CHARS) : '';
  return `${start}…${tail}`;
}

// Regular expressions run out of stack on a word of millions of characters.
const WINDOW_CHARS = 1 << 20;
const MAX_SECRET_CHARS = 1 << 15;

/** The values behind each mask. */
export type SeenSecrets = Map<string, Map<string, number>>;

/** Secrets that look the same when masked are told apart by a number, also in several texts with the same `seen`. */
export function findSecrets(text: string, seen: SeenSecrets = new Map()): FoundSecret[] {
  const found = new Map<string, FoundSecret>();
  for (let from = 0; from < text.length; from += WINDOW_CHARS) {
    let rest = text.slice(from, from + WINDOW_CHARS + MAX_SECRET_CHARS);
    for (const { kind, re, prefix } of COMPILED) {
      rest = rest.replace(re, (value: string, at: number) => {
        // As long as the value, so that `at` stays right.
        const taken = '«'.repeat(value.length);
        // The next window finds it whole.
        if (at >= WINDOW_CHARS) return taken;
        const masked = mask(kind, value, prefix);
        const numbers = seen.get(kind + masked) ?? new Map<string, number>();
        seen.set(kind + masked, numbers);
        const number = numbers.get(value) ?? numbers.size + 1;
        numbers.set(value, number);
        found.set(kind + value, { kind, masked: number === 1 ? masked : `${masked} #${number}` });
        return taken;
      });
    }
  }
  return [...found.values()];
}

/** An RE2 pattern for a line of JSON. It matches every line that holds a secret, and some that hold none. */
export const SECRET_LINE_PATTERN: string = SECRET_PATTERNS.map((p) => p.line ?? p.source)
  // RE2 is linear without an upper bound, and copies the expression for each repeat.
  .map((source) => `(?:${source.replace(/\{(\d+),\d+\}/g, '{$1,}')})`)
  .join('|');
