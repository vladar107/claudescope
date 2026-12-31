import { describe, expect, it } from 'vitest';
import { CREDENTIAL_ROOM, redactText } from '@claudescope/shared';
import { subagentLabel } from '../src/connectors/subagent-label.js';
import { MAX_TOOL_ERROR_TEXT, toolErrorText } from '../src/connectors/tool-errors.js';
import { displayLine, errorLine } from '../src/data/insights/error-signature.js';
import { chars, FAKE_SECRETS, githubToken, longJsonWebToken, pemBody, pemFooter, pemHeader, secretPartsIn } from '../../shared/test/fake-secrets.js';

const MAX_LABEL = 80;
const MAX_LINE = 200;
const MAX_SHOWN = 140;
const REST = 'then go on '.repeat(30);
const LOOKALIKE = 'task-list-of-the-day-for-the-team';

const bearer = `Bea${'rer'}`;
const key = `sk${'-'}`;
const SECRETS: [name: string, secret: string][] = [
  ...Object.entries(FAKE_SECRETS).flatMap(([kind, values]) => values.map((value, n): [string, string] => [`${kind} #${n}`, value])),
  // The secret scan does not report these, but an export hides them.
  ['a short key', `${key}${chars(24)}`],
  ['a slug-like key', `${key}${chars(9)}-${chars(9, 9)}-${chars(9, 18)}`],
  ['a bearer token after a no-break space', `${bearer}\u00a0${chars(30)}`],
  ['a private key with a short body on the same line', `${pemHeader()} ${chars(30)} ${pemFooter()}`],
];

/** `length` characters that end in a space. */
const words = (length: number): string => (length > 0 ? `${'x'.repeat(length - 1)} ` : '');
const upTo = (last: number): number[] => Array.from({ length: last + 1 }, (_, n) => n);
/** How much of a credential to leave before a cut: each number near both of its ends, and every fifth between them. */
const cutsOf = (secret: string): number[] => upTo(secret.length).filter((n) => n <= 24 || n >= secret.length - 8 || n % 5 === 0);
/** Where the credential starts for those cuts at each limit, and the start of the line. */
const startsOf = (secret: string, ...limits: number[]): number[] =>
  [...new Set([0, ...limits.flatMap((limit) => cutsOf(secret).map((n) => limit - n))])].filter((start) => start >= 0);

describe('the label of a subagent', () => {
  const shown = (prompt: string): string => redactText(subagentLabel(prompt));

  it.each(SECRETS)('shows no part of a credential, wherever the limit cuts it (%s)', (_, secret) => {
    const leaks = startsOf(secret, MAX_LABEL).filter((before) => secretPartsIn(secret, shown(`${words(before)}${secret} ${REST}`)).length > 0);
    expect(leaks, 'characters before the credential').toEqual([]);
  });

  // Hidden, the long tokens take little room, so what stands after them gets into the label.
  const first = longJsonWebToken(6000);
  const second = longJsonWebToken(MAX_LABEL + CREDENTIAL_ROOM - first.length - 2, 1);
  it.each(SECRETS.filter(([name]) => !/#[1-9]/.test(name)))('shows no part of a credential after long tokens, wherever a read limit cuts it (%s)', (_, secret) => {
    const leaks = cutsOf(secret).filter((read) => {
      const label = shown(`${first} ${second.slice(0, 40)}${second.slice(40 + read)} ${secret} ${REST}`);
      return !label.startsWith('«') || secretPartsIn(secret, label).length > 0;
    });
    expect(leaks, 'characters of the credential before the read limit').toEqual([]);
  });

  it('shows no part of a token that is longer than any limit', () => {
    const token = longJsonWebToken(20_000);
    expect(secretPartsIn(token, shown(`use ${token} here`))).toEqual([]);
  });

  it('keeps the words before a credential and the length limit', () => {
    for (const [name, secret] of SECRETS) {
      const label = subagentLabel(`Rotate this one, it has leaked: ${secret} ${REST}`);
      expect(label, name).toMatch(/^Rotate this one, it has leaked: .*…$/s);
      expect(label.length, name).toBeLessThanOrEqual(MAX_LABEL + 1);
    }
  });

  it('is the first line of a prompt without credentials, cut at 80 characters', () => {
    const line = 'Map the caves and /Users/alice/src/caves, then report what is in each of them. '.repeat(3).trim();
    expect(subagentLabel(`\n  Map the caves. \r\nThen report.`)).toBe('Map the caves.');
    expect(subagentLabel(line.slice(0, MAX_LABEL - 1) + 'x')).toBe(line.slice(0, MAX_LABEL - 1) + 'x');
    expect(subagentLabel(line)).toBe(`${line.slice(0, MAX_LABEL)}…`);
    expect(subagentLabel(`${line}\n${REST.repeat(100)}`)).toBe(`${line.slice(0, MAX_LABEL)}…`);
    expect(subagentLabel('  \n ')).toBe('');
  });

  it('keeps words that only look like a key, as long as the limit does not cut them', () => {
    for (const before of [0, 10, MAX_LABEL - LOOKALIKE.length]) {
      const line = `${words(before)}${LOOKALIKE} ${REST}`;
      expect(subagentLabel(line), `${before} characters before`).toBe(`${line.slice(0, MAX_LABEL)}…`);
    }
  });

  it('is the same for a long prompt without white space, such as JSON', () => {
    const prompt = JSON.stringify({ files: upTo(1500).map((n) => `src/file${n}.ts`) });
    expect(subagentLabel(prompt)).toBe(`${prompt.slice(0, MAX_LABEL)}…`);
  });
});

describe('the error line of a tool result', () => {
  const shown = (body: string): string => displayLine(errorLine(body) ?? '');
  const stored = (body: string): string => toolErrorText([{ type: 'tool_result', is_error: true, content: body }])!;

  it.each(SECRETS)('shows no part of a credential, wherever a limit cuts it (%s)', (_, secret) => {
    const leaks = startsOf(secret, MAX_SHOWN, MAX_LINE).filter((before) => {
      const start = words(before);
      // For a credential of several lines, the first body picks its first line and the second one its last.
      const bodies = [`Error: ${start.slice(7)}${secret} ${REST}`, `${start}${secret} was denied`];
      return bodies.some((body) => {
        const line = shown(body);
        return line === '' || line.length > MAX_SHOWN || secretPartsIn(secret, line).length > 0;
      });
    });
    expect(leaks, 'characters before the credential').toEqual([]);
  });

  it.each(SECRETS)('shows no part of a credential that the index cut (%s)', (_, secret) => {
    const line = 'Error: rejected ';
    const leaks = cutsOf(secret).filter((kept) => {
      const log = 'one more line\n'.repeat(400).slice(-(MAX_TOOL_ERROR_TEXT - line.length - kept));
      const body = stored(`${log}${line}${secret} ${REST}`);
      const shownLine = shown(body);
      return body.length !== MAX_TOOL_ERROR_TEXT || !shownLine.startsWith('Error: rejected') || secretPartsIn(secret, shownLine).length > 0;
    });
    expect(leaks, 'characters of the credential in the index').toEqual([]);
  });

  it('shows no part of a password that the index cut at a surrogate pair, or after more characters than code points', () => {
    const start = `Error: cannot reach postgres${'://'}admin:${chars(12)}`;
    const log = (length: number): string => 'one more line\n'.repeat(400).slice(-length);
    const pair = stored(`${log(MAX_TOOL_ERROR_TEXT - 1 - start.length)}${start}\u{1F511}${chars(5)}@db.example.com/app`);
    expect(pair).toHaveLength(MAX_TOOL_ERROR_TEXT - 1);
    // DuckDB counts code points, so its cut leaves a longer string.
    const points = `${'\u{1F511}'.repeat(9)}\n${log(MAX_TOOL_ERROR_TEXT - 10 - start.length)}${start}`;
    expect([...points]).toHaveLength(MAX_TOOL_ERROR_TEXT);
    for (const body of [pair, points]) {
      expect(shown(body)).toMatch(/^Error: cannot reach/);
      expect(secretPartsIn(`admin:${chars(12)}`, shown(body))).toEqual([]);
    }
  });

  it('shows no part of a bearer token that stands on the line after its scheme', () => {
    const token = chars(40);
    expect(secretPartsIn(token, shown(`Error: rejected the header Authorization: ${bearer}\n${token} is invalid`))).toEqual([]);
  });

  it('says that a credential was there, also at the end of a body that is whole', () => {
    expect(shown(`Error: bad token ${githubToken()}`)).toBe('Error: bad token «redacted-token»');
  });

  it('is the whole line up to 200 characters, and shows 140, when there are no credentials', () => {
    const line = `Error: cannot open ${LOOKALIKE} in /opt/caves, ${'as the map is gone '.repeat(20)}`.trim();
    expect(errorLine(`start\n${line.slice(0, MAX_LINE - 1)}x\nend`)).toBe(`${line.slice(0, MAX_LINE - 1)}x`);
    expect(errorLine(line)).toBe(line.slice(0, MAX_LINE));
    const plain = line.replace(LOOKALIKE, 'the map');
    expect(displayLine(plain.slice(0, MAX_LINE))).toBe(`${plain.slice(0, MAX_SHOWN - 1)}…`);
    expect(displayLine(plain.slice(0, MAX_SHOWN))).toBe(plain.slice(0, MAX_SHOWN));
    expect(errorLine(stored(`${line}\n${'one more line\n'.repeat(400)}`))).toBe(line.slice(0, MAX_LINE));
  });

  it('is found after a certificate, which is no private key, in a body that the index cut', () => {
    const certificate = ['-----BEGIN CERTIFICATE-----', ...pemBody(12), '-----END CERTIFICATE-----'].join('\n');
    const line = 'Error: the certificate chain is invalid';
    const body = stored(`${certificate}\n${line}\n${'one more line\n'.repeat(400)}`);
    expect(body).toHaveLength(MAX_TOOL_ERROR_TEXT);
    expect(errorLine(body)).toBe(line);
  });

  it('is the same when the index cut a long body without white space, such as JSON', () => {
    const body = JSON.stringify({ error: { code: 'not_found' }, requests: upTo(500).map((n) => ({ n, ok: false })) });
    expect(errorLine(stored(body))).toBe(body.slice(0, MAX_LINE));
  });
});
