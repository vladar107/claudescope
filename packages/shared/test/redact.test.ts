import { describe, expect, it } from 'vitest';
import { redactText } from '../src/redact.js';
import { chars, HEX_KEY, jsonWebToken, pemHeader, pemFooter } from './fake-secrets.js';

describe('home directory paths', () => {
  it('masks POSIX home paths, keeping the trailing path', () => {
    expect(redactText('/Users/alice/src/app/index.ts')).toBe('~/src/app/index.ts');
    expect(redactText('/home/alice/src/app')).toBe('~/src/app');
  });

  it('masks Windows home paths (both separators, either drive-letter case)', () => {
    expect(redactText('C:\\Users\\alice\\src\\app')).toBe('~\\src\\app');
    expect(redactText('c:\\Users\\alice\\src')).toBe('~\\src');
    expect(redactText('D:/Users/alice/src')).toBe('~/src');
  });

  it('drops the username, which is the point', () => {
    for (const p of ['/Users/alice/x', '/home/alice/x', 'C:\\Users\\alice\\x']) {
      expect(redactText(p)).not.toContain('alice');
    }
  });

  it('masks every occurrence in a longer body', () => {
    const out = redactText('read C:\\Users\\bob\\a.ts then /Users/bob/b.ts');
    expect(out).toBe('read ~\\a.ts then ~/b.ts');
  });

  it('leaves paths with no home segment alone', () => {
    expect(redactText('/usr/local/bin/node')).toBe('/usr/local/bin/node');
    expect(redactText('/opt/tools/bin')).toBe('/opt/tools/bin');
  });

  it('also masks a home-looking segment mid-path', () => {
    expect(redactText('/mnt/backup/Users/alice/src')).toBe('/mnt/backup~/src');
    expect(redactText('/var/Users/notahome')).toBe('/var~');
  });
});

describe('secrets', () => {
  it('masks the prefix-anchored patterns it claims to cover', () => {
    const cases: [string, string][] = [
      ['sk-abcdefghijklmnopqrstuvwx', '«redacted-key»'],
      ['ghp_abcdefghijklmnopqrstuvwxyz12', '«redacted-token»'],
      ['github_pat_abcdefghijklmnopqrstuv', '«redacted-token»'],
      ['AKIAIOSFODNN7EXAMPLE', '«redacted-aws-key»'],
      ['xoxb-1234567890-abcdefg', '«redacted-slack-token»'],
    ];
    for (const [secret, marker] of cases) {
      const out = redactText(`token: ${secret}`);
      expect(out).toContain(marker);
      expect(out).not.toContain(secret);
    }
  });

  it('masks a private key block including its body', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nsecretline\n-----END RSA PRIVATE KEY-----';
    const out = redactText(key);
    expect(out).toBe('«redacted-private-key»');
    expect(out).not.toContain('secretline');
  });

  it('keeps a Bearer scheme readable while masking the credential', () => {
    expect(redactText('Authorization: Bearer abcdefghijklmnopqrst')).toBe(
      'Authorization: Bearer «redacted»',
    );
  });

  it('does not fire on short lookalikes (false positives are worse here)', () => {
    expect(redactText('sk-short')).toBe('sk-short');
    expect(redactText('the task is done')).toBe('the task is done');
  });
});

// What redactText hid before the scan for secrets shared its patterns. The new list may hide more, never less.
const EARLIER = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+([A-Za-z0-9._-]{16,})/g,
  /-----BEGIN [^-]*PRIVATE KEY-----([\s\S]*?)-----END [^-]*PRIVATE KEY-----/g,
];

describe('everything that was redacted before the scan for secrets', () => {
  const TAIL = 'TheEndOfIt';
  const key = `sk${'-'}`;
  const bearer = `Bea${'rer'}`;

  it.each([
    ['a slug-like key', `${key}list-of-the-day-${TAIL}`],
    ['a long key with a dash after its first part', `${key}${chars(40)}-${TAIL}`],
    ['a long key with an underscore after its first part', `${key}${chars(40)}_${TAIL}`],
    ['an OpenRouter key that goes on after its digits', `${HEX_KEY}${TAIL}`],
    ['a short project key', `${key}proj-ab-${TAIL}`],
    ['an Anthropic key', `${key}ant-${chars(20)}-${TAIL}`],
    ['a bearer token', `${bearer} ${chars(20)}${TAIL}`],
    ['a bearer token on the next line', `${bearer}\n${chars(20)}${TAIL}`],
    ['a bearer token after many spaces', `${bearer}${' '.repeat(30)}${chars(20)}${TAIL}`],
    ['a bearer token after a no-break space', `${bearer}\u00a0${chars(20)}${TAIL}`],
    ['a bearer token that is a JSON Web Token', `${bearer} ${jsonWebToken()}${TAIL}`],
    ['a bearer token of five parts, the first two of them JSON', `${bearer} ${jsonWebToken()}.${chars(16)}.${TAIL}`],
    ['a bearer token that starts like another format', `${bearer} h${'f_'}${chars(34)}.${TAIL}`],
    ['a key of short lines', `${pemHeader()}\nabc\n${TAIL}\n${pemFooter()}`],
    ['a key with a line of dashes in it', `${pemHeader()}\nabc\n-----\n${TAIL}\n${pemFooter()}`],
    ['a key with a name in small letters', `${pemHeader('Acme ')}\n${TAIL}\n${pemFooter('Acme ')}`],
    ['a key with a long name', `${pemHeader('A'.repeat(50) + ' ')}\n${TAIL}\n${pemFooter()}`],
  ])('is still redacted: %s', (_, text) => {
    const hidden = EARLIER.flatMap((re) => [...text.matchAll(re)].map((m) => m[1] ?? m[0]));
    expect(hidden.join(' '), 'the earlier patterns hid it').toContain(TAIL);
    expect(redactText(`before ${text} after`)).not.toContain(TAIL);
  });
});
