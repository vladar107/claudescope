import { describe, expect, it } from 'vitest';
import { findSecrets, SECRET_LABELS, type SecretKind, type SeenSecrets } from '../src/secrets.js';
import { redactText } from '../src/redact.js';
import {
  anthropicKey, chars, FAKE_SECRETS, githubToken, jsonWebToken, pem, pemBody, pemFooter, pemHeader,
} from './fake-secrets.js';

const ALL = Object.entries(FAKE_SECRETS).flatMap(([kind, values]) => values.map((value) => [kind as SecretKind, value] as const));
const named = ALL.map(([kind, value], n) => [`${kind} #${n}`, kind, value] as const);
const kindsIn = (text: string): SecretKind[] => findSecrets(text).map((s) => s.kind);

describe('a known format', () => {
  it('has a name', () => {
    expect(Object.keys(SECRET_LABELS).sort()).toEqual(Object.keys(FAKE_SECRETS).sort());
  });

  it.each(named)('is found once, by its kind, wherever it stands (%s)', (_, kind, value) => {
    for (const text of [value, `KEY=${value}`, `"${value}"`, `before\n${value}\nafter`, `a\t${value} b`, `(${value})`]) {
      expect(kindsIn(text), JSON.stringify(text.slice(0, 20))).toEqual([kind]);
    }
  });

  it.each(named)('is masked, so that at most its prefix and four characters show (%s)', (_, kind, value) => {
    const { masked } = findSecrets(`x ${value} y`)[0]!;
    expect(masked).toContain('…');
    const [start, end] = masked.split('…') as [string, string];
    expect(value.startsWith(start)).toBe(true);
    expect(end.length).toBeLessThanOrEqual(4);
    if (end) expect(value.endsWith(end)).toBe(true);
    if (kind !== 'private-key') expect(start.length).toBeLessThan(value.length / 2);
    if (kind === 'private-key' || kind === 'connection-string') expect(end).toBe('');
  });

  it.each(named)('is hidden in an export (%s)', (_, kind, value) => {
    const out = redactText(`before ${value} after`);
    expect(out).toMatch(/^before .*«redacted[^»]*».* after$/);
    const secret = kind === 'connection-string' ? value.slice(0, value.indexOf('@')) : value;
    for (let at = 0; at + 12 <= secret.length; at += 12) {
      const part = secret.slice(at, at + 12);
      if (/^[A-Za-z0-9]+$/.test(part)) expect(out).not.toContain(part);
    }
  });
});

describe('several secrets in one text', () => {
  it('are all found, and one that is repeated counts once', () => {
    const text = [githubToken(1), anthropicKey(), githubToken(1), githubToken(2)].join('\n');
    expect(kindsIn(text).sort()).toEqual(['anthropic-key', 'github-token', 'github-token']);
  });

  it('are told apart when they look the same once masked', () => {
    const [a, b] = ['A', 'B'].map((c) => githubToken().replace(/^(gh._)./, `$1${c}`));
    const masks = findSecrets(`${a} ${b} ${a}`).map((s) => s.masked);
    expect(new Set(masks).size).toBe(2);
  });

  it('are told apart also in several texts that belong together', () => {
    const seen: SeenSecrets = new Map();
    const url = (password: string): string => `postgres:${'//'}app:${password}@db.example.com/app`;
    const masked = (text: string): string[] => findSecrets(text, seen).map((s) => s.masked);
    expect(masked(url('Xk4Qz81nWm'))).toEqual([`postgres:${'//'}…`]);
    expect(masked(url('Yp7Rt52vLs'))).toEqual([`postgres:${'//'}… #2`]);
    expect(masked(`${url('Yp7Rt52vLs')} ${url('Xk4Qz81nWm')}`).sort()).toEqual([`postgres:${'//'}…`, `postgres:${'//'}… #2`]);
    expect(findSecrets(url('Yp7Rt52vLs')).map((s) => s.masked), 'alone').toEqual([`postgres:${'//'}…`]);
  });
});

describe('a private key', () => {
  const inDiff = (key: string, sign: string): string => key.split('\n').map((l) => sign + l).join('\n');

  it.each([
    ['whole', pem()],
    ['removed in a diff', inDiff(pem(), '-')],
    ['added in a diff', inDiff(pem(), '+')],
    ['on indented lines', inDiff(pem(), '    ')],
    ['with line numbers', pem().split('\n').map((l, n) => `${n + 1}\t${l}`).join('\n')],
    ['with Windows line ends', pem().replaceAll('\n', '\r\n')],
    ['with \\n as text', pem().replaceAll('\n', '\\n')],
    ['with a passphrase header', [pemHeader('RSA '), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0A1B2C', '', ...pemBody(), pemFooter('RSA ')].join('\n')],
    ['cut before its end', [pemHeader('RSA '), ...pemBody(5)].join('\n')],
    ['cut before its end, with \\n as text', [pemHeader(), ...pemBody(5)].join('\\n')],
    ['cut before its end, removed in a diff', inDiff([pemHeader(), ...pemBody(5)].join('\n'), '-')],
  ])('is found and redacted %s', (_, key) => {
    expect(kindsIn(`before\n${key}\nafter`)).toEqual(['private-key']);
    const out = redactText(`before\n${key}\nafter`);
    expect(out).toMatch(/^before\n.*«redacted-private-key»[^]*after$/);
    for (const line of pemBody(5)) expect(out).not.toContain(line);
  });

  const encrypted = [pemHeader('RSA '), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0A1B2C', '', ...pemBody(), pemFooter('RSA ')].join('\n');
  it.each<[string, (key: string) => string]>([
    ['removed in a diff', (key) => inDiff(key, '-')],
    ['added in a diff', (key) => inDiff(key, '+')],
    ['unchanged in a diff', (key) => inDiff(key, ' ')],
    ['on indented lines', (key) => inDiff(key, '    ')],
    ['with the line numbers of a tool that reads files', (key) => key.split('\n').map((l, n) => `${String(n + 1).padStart(6)}\t${l}`).join('\n')],
    ['with Windows line ends', (key) => key.replaceAll('\n', '\r\n')],
    ['with \\n as text', (key) => key.replaceAll('\n', '\\n')],
    ['with \\r\\n as text', (key) => key.replaceAll('\n', '\\r\\n')],
  ])('is found %s, with header lines and without', (_, form) => {
    expect(kindsIn(form(pem()))).toEqual(['private-key']);
    expect(kindsIn(form(encrypted)), 'with header lines').toEqual(['private-key']);
  });

  it('needs a body', () => {
    const withBody = (n: number): string => [pemHeader(), chars(n), pemFooter()].join('\n');
    expect(kindsIn(withBody(40))).toEqual(['private-key']);
    expect(kindsIn(withBody(39))).toEqual([]);
  });

  it.each([
    ['code that strips both ends', `const der = pem.replace('${pemHeader()}', '').replace('${pemFooter()}', '').replace(/\\s/g, '');`],
    ['code that strips both ends, on two lines', `pem\n  .replace("${pemHeader()}\\n", "")\n  .replace("\\n${pemFooter()}", "")`],
    ['code that looks for both ends', `if (s.includes('${pemHeader('RSA ')}') && s.includes('${pemFooter('RSA ')}')) return true;`],
    ['a key that the docs leave out', `${pemHeader()}\n...\n${pemFooter()}`],
    ['a key that the docs leave out, on one line', `${pemHeader()}\\n...\\n${pemFooter()}`],
  ])('is not reported for %s, but an export hides what is between', (_, text) => {
    expect(findSecrets(text)).toEqual([]);
    const out = redactText(text);
    expect(out).toContain('«redacted-private-key»');
    expect(out).not.toMatch(/BEGIN|END/);
  });

  it('is no secret when only its first line is named', () => {
    expect(findSecrets(`grep -r "${pemHeader('RSA ')}" src`)).toEqual([]);
  });

  it('counts each of two', () => {
    expect(kindsIn(`${pem('RSA ')}\n${pem('EC ')}`)).toEqual(['private-key', 'private-key']);
  });
});

describe('what is no known secret', () => {
  const url = (user: string, password: string, host = 'db.example.com'): string => `postgres:${'//'}${user}:${password}@${host}/app`;

  it.each([
    ['a slug with "sk-" in it', 'task-list-of-the-day-with-many-words'],
    ['a slug with "sk-ant-" in it', 'task-ant-colony-optimization-notes'],
    ['a slug with "sk-admin-" in it', 'feat/task-admin-dashboard-redesign-v2'],
    ['a slug with "sk-proj-" in it', 'risk-proj-assessment-for-the-quarter'],
    ['a slug that starts with "sk-"', 'sk-learn-pipeline-with-grid-search'],
    ['a word that ends in "sk-" and a long id', `task-${chars(40)}`],
    ['a password from a variable', url('u', '${PW}', 'h')],
    ['a password from $PW', url('u', '$PW')],
    ['a password from a template', url('u', '{{ password }}')],
    ['a password placeholder', url('u', '<password>')],
    ['a masked password', url('u', '****')],
    ['a URL without a password', `https:${'//'}git@github.com/acme/app.git`],
    ['a URL with a port', `http:${'//'}localhost:8080/@vite/client`],
    ['two parts of a token', jsonWebToken().split('.').slice(0, 2).join('.')],
    ['a digest', `sha256:${'0a1b2c3d'.repeat(8)}`],
    ['a uuid', '3f2a1b4c-1111-4222-8333-444455556666'],
    ['the short start of a key', 'sk-ant-api03'],
  ])('is not reported: %s', (_, text) => {
    expect(findSecrets(text)).toEqual([]);
    expect(findSecrets(`see ${text} for more`)).toEqual([]);
  });
});

describe('a long text', () => {
  const MB = 1 << 20;
  // The start of each form, which a slow pattern would read again from every place.
  const starts = [
    ...new Set(ALL.map(([, value]) => value.slice(0, Math.min(12, Math.ceil(value.length / 3))))),
    pemHeader(), `${pemHeader()}\n`, `${jsonWebToken().split('.')[0]}.`, `Bea${'rer '}`, 'Bea' + 'rer' + ' '.repeat(20),
    'postgres:' + '//', 'postgres:' + '//a:', '-', '-----', '1', '\\n', 'eyJ', ' ',
  ];
  const timeOf = (text: string): number => {
    const start = performance.now();
    findSecrets(text);
    redactText(text);
    return performance.now() - start;
  };

  it.each(starts.map((s) => [JSON.stringify(s), s]))('takes no longer than its length allows after %s', (_, start) => {
    // A quadratic pattern takes minutes for this.
    expect(timeOf(start.repeat(Math.ceil(MB / 4 / start.length)))).toBeLessThan(5_000);
    expect(timeOf(start + 'a'.repeat(MB / 4))).toBeLessThan(5_000);
    expect(timeOf(start + '1'.repeat(MB / 4))).toBeLessThan(5_000);
  });

  it.each(['sk-', 'eyJ', 'gh' + 'p_', `Bea${'rer '}`, `${pemHeader()}\n`])('of one word that starts with "%s" does not throw', (start) => {
    expect(() => findSecrets(start + 'a'.repeat(12 * MB))).not.toThrow();
  });

  it('of a key without its end throws neither in the scan nor in an export', () => {
    const cut = `${pemHeader('RSA ')}\n${chars(48).repeat(12 * MB / 48)}`;
    expect(kindsIn(cut)).toEqual(['private-key']);
    expect(() => redactText(cut)).not.toThrow();
  });

  it('loses no secret, wherever it stands', () => {
    const key = anthropicKey();
    const [{ masked }] = findSecrets(key) as [{ masked: string }];
    for (const at of [0, MB - key.length, MB - key.length + 1, MB - 10, MB - 1, MB, MB + 1, 2 * MB - 5, 3 * MB]) {
      const text = `${'. '.repeat(at / 2)}${at % 2 ? '.' : ''}${key} ${'. '.repeat(MB)}`;
      expect(text.indexOf(key)).toBe(at);
      expect(findSecrets(text), `at ${at}`).toEqual([{ kind: 'anthropic-key', masked }]);
    }
  });

  it('counts a secret once that stands in far parts of it', () => {
    expect(findSecrets([githubToken(), githubToken(), githubToken(3)].join(' .'.repeat(MB)))).toHaveLength(2);
  });
});
