import { describe, expect, it } from 'vitest';
import { cleanFallbackTitle, cleanFallbackTitleCandidate, SOURCE_READ_LENGTH, TITLE_MAX_LENGTH } from '../src/data/sessions/title.js';
import { redactText } from '@claudescope/shared';
import { chars, FAKE_SECRETS, HEX_KEY, jsonWebToken, longJsonWebToken, pemFooter, pemHeader } from '../../shared/test/fake-secrets.js';

describe('cleanFallbackTitle', () => {
  it('returns empty for empty/nullish input', () => {
    expect(cleanFallbackTitle('')).toBe('');
    expect(cleanFallbackTitle(null)).toBe('');
    expect(cleanFallbackTitle(undefined)).toBe('');
    expect(cleanFallbackTitle('   \n\t  ')).toBe('');
  });

  it('strips leading markdown heading markers', () => {
    expect(cleanFallbackTitle('# Fix the indexer bug')).toBe('Fix the indexer bug');
    expect(cleanFallbackTitle('### deeply nested heading')).toBe('deeply nested heading');
  });

  it('strips surrounding markdown emphasis', () => {
    expect(cleanFallbackTitle('**Bold ask**')).toBe('Bold ask');
    expect(cleanFallbackTitle('`run the build`')).toBe('run the build');
    expect(cleanFallbackTitle('_make it faster_')).toBe('make it faster');
  });

  it('strips wrapper/XML-ish tags inline', () => {
    expect(cleanFallbackTitle('<INSTRUCTIONS>do the thing</INSTRUCTIONS>')).toBe('do the thing');
  });

  it('skips a clearly injected instructions blob and uses the real prose line', () => {
    const raw = [
      '# AGENTS.md instructions for /Users/vramazaev/src/transript-viewer',
      '<INSTRUCTIONS>',
      'Please add a fallback title cleaner',
      '</INSTRUCTIONS>',
    ].join('\n');
    expect(cleanFallbackTitle(raw)).toBe('Please add a fallback title cleaner');
  });

  it('skips the pathless Codex instructions heading', () => {
    const raw = [
      '# AGENTS.md instructions',
      '<INSTRUCTIONS>',
      '</INSTRUCTIONS>',
      'Restore the real session name',
    ].join('\n');
    expect(cleanFallbackTitle(raw)).toBe('Restore the real session name');
  });

  it('does not broadly classify other instruction headings as injected', () => {
    expect(cleanFallbackTitle('# Project instructions\nKeep this heading visible')).toBe(
      'Project instructions',
    );
    expect(cleanFallbackTitle('# Project instructions for /tmp\nKeep the real prompt')).toBe(
      'Keep the real prompt',
    );
  });

  it('skips lone wrapper tag lines and system-reminder preambles', () => {
    const raw = [
      '<system-reminder>',
      'Caveat: the harness injected this',
      '',
      'Refactor the connector registry',
    ].join('\n');
    expect(cleanFallbackTitle(raw)).toBe('Refactor the connector registry');
  });

  it('collapses internal whitespace and newlines to single spaces', () => {
    expect(cleanFallbackTitle('hello   world')).toBe('hello world');
    expect(cleanFallbackTitle('keep\tthe tabs   tidy')).toBe('keep the tabs tidy');
  });

  it('truncates long titles with an ellipsis, never exceeding the max length', () => {
    const long = 'a'.repeat(200);
    const out = cleanFallbackTitle(long);
    expect(out.length).toBe(TITLE_MAX_LENGTH);
    expect(out.endsWith('…')).toBe(true);
    expect(out.startsWith('aaaa')).toBe(true);
  });

  it('does not truncate when at or under the limit', () => {
    const exact = 'x'.repeat(TITLE_MAX_LENGTH);
    expect(cleanFallbackTitle(exact)).toBe(exact);
    expect(cleanFallbackTitle(exact).endsWith('…')).toBe(false);
  });

  it('trims a dangling space before the ellipsis on truncation', () => {
    const word = 'word ';
    const raw = word.repeat(40);
    const out = cleanFallbackTitle(raw);
    expect(out.endsWith(' …')).toBe(false);
    expect(out.endsWith('…')).toBe(true);
  });

  it('is deterministic: same input twice yields identical output', () => {
    const raw = '# AGENTS.md instructions for /x\n<INSTRUCTIONS>\nDo work\n</INSTRUCTIONS>';
    expect(cleanFallbackTitle(raw)).toBe(cleanFallbackTitle(raw));
  });

  it('falls back to the first non-empty line when no line is clean prose', () => {
    expect(cleanFallbackTitle('<INSTRUCTIONS>only a wrapped blob</INSTRUCTIONS>')).toBe(
      'only a wrapped blob',
    );
  });
});

describe('cleanFallbackTitleCandidate', () => {
  it('skips an interrupt marker so an untitled session is not named after it', () => {
    expect(cleanFallbackTitleCandidate('[Request interrupted by user]')).toBe('');
    expect(cleanFallbackTitleCandidate('[Request interrupted by user for tool use]')).toBe('');
  });
});

describe('a credential in the first message', () => {
  const SOURCE_LIMIT = 4096;
  const INJECTED = '<context>\n';
  const key = `sk${'-'}`;
  const bearer = `Bea${'rer'}`;

  /** The text starts right after `before` characters. Only the last line is prose, so the title starts within 80 of them. */
  const messageWith = (text: string, before: number): string => {
    const injected = INJECTED.repeat(Math.max(0, Math.ceil((before - TITLE_MAX_LENGTH) / INJECTED.length)));
    const words = before - injected.length;
    return `${injected}${words > 0 ? `${'x'.repeat(words - 1)} ` : ''}${text} ${'then go on '.repeat(20)}`;
  };
  const titleWith = (text: string, before: number): string => cleanFallbackTitleCandidate(messageWith(text, before));

  /** Four characters in a row are a part. The bearer scheme, the host of a URL and the lines around a private key are no secret. */
  const partsLeft = (text: string, shown: string): string[] => {
    const secret = text.replace(new RegExp(`^${bearer}\\s+`), '').replace(/@.*$/, '').replace(/-----[^-]+-----/g, '');
    const readable = shown.replace(/«[^»]*(?:»|$)/g, '«»');
    return Array.from({ length: secret.length - 3 }, (_, n) => secret.slice(n, n + 4)).filter((part) => readable.includes(part));
  };
  const starts = (text: string): number[] => {
    const upTo = (limit: number, reach: number): number[] => Array.from({ length: reach + 1 }, (_, n) => limit - n);
    return [...upTo(TITLE_MAX_LENGTH, TITLE_MAX_LENGTH), ...upTo(SOURCE_LIMIT, Math.min(text.length, TITLE_MAX_LENGTH))];
  };

  const known = Object.entries(FAKE_SECRETS).flatMap(([kind, values]) => values.map((value, n) => [`${kind} #${n}`, value] as const));

  it.each(known)('leaves no part of it in the title, wherever a limit cuts it (%s)', (_, secret) => {
    const leaks = starts(secret).filter((before) => partsLeft(secret, titleWith(secret, before)).length > 0);
    expect(leaks.join(' '), 'characters before the credential').toBe('');
  });

  // The name of each says why the scan for secrets does not take all of it. An export hides it whole.
  const wide = [
    ['a short key', `${key}${chars(24)}`],
    ['a slug-like key', `${key}${chars(9)}-${chars(9, 9)}-${chars(9, 18)}`],
    ['a long key with a dash after its first part', `${key}${chars(34)}-${chars(12, 34)}`],
    ['a long key with an underscore after its first part', `${key}${chars(34)}_${chars(12, 34)}`],
    ['an OpenRouter key that goes on after its digits', `${HEX_KEY}${chars(12, 7)}`],
    ['a bearer token after a no-break space', `${bearer}\u00a0${chars(30)}`],
    ['a bearer token after many spaces', `${bearer}${' '.repeat(30)}${chars(30)}`],
    ['a bearer token of five parts, the first two of them JSON', `${bearer} ${jsonWebToken()}.${chars(16, 5)}.${chars(16, 21)}`],
    ['a bearer token that starts like another format', `${bearer} h${'f_'}${chars(34)}.${chars(12, 34)}`],
    ['a private key with a short body on the same line', `${pemHeader()} ${chars(30)} ${pemFooter()}`],
    ['a private key with a short body and no space around it', `${pemHeader('EC ')}${chars(38)}${pemFooter('EC ')}`],
    ['a private key with a short body and line breaks as text', [pemHeader(), chars(16), chars(16, 16), pemFooter()].join('\\n')],
  ] as const;

  it.each(wide)('leaves nothing that an export of the title would show: %s', (_, secret) => {
    expect(partsLeft(secret, redactText(messageWith(secret, 0))), 'the export hides it in the message').toEqual([]);
    const leaks = starts(secret).filter((before) => partsLeft(secret, redactText(titleWith(secret, before))).length > 0);
    expect(leaks.join(' '), 'characters before the credential').toBe('');
  });

  // Hidden, the long tokens take little room, so what stands at the end of the text that is read gets into the title.
  it.each([...known, ...wide])('leaves no part of it when the text that is read ends in it, after long tokens (%s)', (_, secret) => {
    const leaks = Array.from({ length: secret.length }, (_, n) => n + 1).filter((read) => {
      const first = longJsonWebToken(8000);
      const second = longJsonWebToken(SOURCE_READ_LENGTH - read - first.length - 2, 1);
      const message = `${first} ${second} ${secret} why`;
      const title = cleanFallbackTitleCandidate(message.slice(0, SOURCE_READ_LENGTH));
      expect(title).toMatch(/^«/);
      return partsLeft(secret, redactText(title)).length > 0;
    });
    expect(leaks.join(' '), 'characters of the credential that are read').toBe('');
  });

  it('keeps the words before it and the length limit', () => {
    for (const [, secret] of known) {
      const title = cleanFallbackTitleCandidate(`Please rotate this one for me, it has leaked: ${secret} ${'and then '.repeat(20)}`);
      expect(title).toMatch(/^Please rotate this one for me, it has leaked: /);
      expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
    }
  });

  it('is not seen in words that only look like a key, as long as no limit cuts them', () => {
    const words = 'task-list-of-the-day-for-the-team';
    expect(cleanFallbackTitleCandidate(`Write the ${words} page`)).toBe(`Write the ${words} page`);
    // The ellipsis takes the last place, so the words that end right before it are whole.
    const last = TITLE_MAX_LENGTH - 1 - words.length;
    for (const before of [0, 10, last]) {
      expect(titleWith(words, before), `${before} characters before`).toContain(words);
    }
    const line = `The ${words}`;
    const upToLimit = `${'\n'.repeat(SOURCE_LIMIT - line.length)}${line}`;
    expect(cleanFallbackTitleCandidate(`${upToLimit}\nand the rest`)).toBe(line);
  });
});
