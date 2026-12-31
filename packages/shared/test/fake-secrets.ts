import type { SecretKind } from '../src/secrets.js';

// Joined from parts, so that no scanner of this repository takes one for a real key.
const join = (...parts: string[]): string => parts.join('');

const ALNUM = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6';
const HEX = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
export const HEX_KEY = join('sk-', 'or-', 'v1-', HEX, HEX);
const UPPER = 'Q7R2S9T4U1V8W3X6';
const DASHES = '-----';

/** `n` letters and digits, other ones for every `salt`. */
export const chars = (n: number, salt = 0): string =>
  Array.from({ length: n }, (_, i) => ALNUM[(i + salt) % ALNUM.length]).join('');

export const pemHeader = (label = ''): string => join(DASHES, 'BEGIN ', label, 'PRIVATE KEY', DASHES);
export const pemFooter = (label = ''): string => join(DASHES, 'END ', label, 'PRIVATE KEY', DASHES);
export const pemBody = (lines = 3): string[] => Array.from({ length: lines }, (_, n) => chars(64, n));
export const pem = (label = 'RSA '): string => [pemHeader(label), ...pemBody(), pemFooter(label)].join('\n');

const jwt = (salt = 0): string => ['', '', ''].map((_, n) => join(n < 2 ? 'eyJ' : '', chars(30, n + salt))).join('.');

/** At least one value of every kind and prefix that the scan knows. */
export const FAKE_SECRETS: Record<SecretKind, readonly string[]> = {
  'anthropic-key': [join('sk-', 'ant-', 'api03-', chars(40), '-', chars(20), '_AA')],
  'openai-key': ['proj', 'svcacct', 'admin'].map((k) => join('sk-', k, '-', chars(48))),
  'openrouter-key': [HEX_KEY],
  'sk-key': [join('sk-', chars(48))],
  'github-token': [...'oprsu'].map((k) => join('gh', k, '_', chars(36))).concat(join('github_', 'pat_', chars(22), '_', chars(59))),
  'gitlab-token': [join('gl', 'pat-', chars(20))],
  'aws-key-id': ['AK', 'AS'].map((k) => join(k, 'IA', UPPER)),
  'google-key': [join('AI', 'za', chars(35))],
  'google-oauth-secret': [join('GOC', 'SPX-', chars(28))],
  'slack-token': [...'abeprs'].map((k) => join('xo', 'x', k, '-', '1234567890-', chars(24))).concat(join('xa', 'pp-1-', 'A0B1C2D3-', chars(24))),
  'slack-webhook': [join('hooks.slack', '.com/services/', 'T0A1B2C3D/B0A1B2C3D/', chars(24))],
  'stripe-key': [...'sr'].map((k) => join(k, 'k_', 'live_', chars(24))),
  'npm-token': [join('np', 'm_', chars(36))],
  'pypi-token': [join('py', 'pi-', 'AgE', chars(60))],
  'huggingface-token': [join('h', 'f_', chars(34))],
  'sendgrid-key': [join('S', 'G.', chars(22), '.', chars(43))],
  'digitalocean-token': [...'opr'].map((k) => join('do', k, '_', 'v1_', HEX, HEX)),
  'telegram-token': [join('123456789', ':', 'AA', chars(33))],
  'private-key': ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '].map(pem),
  'connection-string': [
    'postgres', 'postgresql', 'mysql', 'mongodb', 'mongodb+srv', 'redis', 'rediss', 'amqp', 'https',
  ].map((scheme) => join(scheme, '://', 'admin:', chars(12), '@', 'db.example.com/app')),
  jwt: [jwt()],
  'bearer-token': [join('Bea', 'rer ', chars(32))],
};

export const githubToken = (salt = 0): string => join('gh', 'p_', chars(36, salt));
export const anthropicKey = (salt = 0): string => join('sk-', 'ant-', 'api03-', chars(40, salt));
export const jsonWebToken = jwt;
/** One of exactly `length` characters, in its second part as real ones that hold many claims. */
export const longJsonWebToken = (length: number, salt = 0): string => {
  const [head, claims, signature] = jwt(salt).split('.') as [string, string, string];
  return [head, claims + chars(length - jwt(salt).length, salt), signature].join('.');
};

/**
 * The parts of `size` characters of a secret that `shown` still has outside the redaction markers. The bearer scheme,
 * the host of a URL and the lines around a private key are no secret.
 */
export const secretPartsIn = (secret: string, shown: string, size = 4): string[] => {
  const hidden = secret.replace(/^Bearer\s+/, '').replace(/@.*$/, '').replace(/-----[^-]+-----/g, '');
  const readable = shown.replace(/«[^»]*(?:»|$)/g, '«»');
  return Array.from({ length: hidden.length - size + 1 }, (_, n) => hidden.slice(n, n + size)).filter((part) => readable.includes(part));
};
