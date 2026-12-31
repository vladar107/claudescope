import { describe, expect, it } from 'vitest';
import { correctionPhrase } from '../src/data/insights/correction-phrases.js';

describe('correctionPhrase', () => {
  // Each correction stands before its nearest turn that is none.
  it.each([
    ['I said two spaces', 'i said', 'I say we start'],
    ['\n  I SAID two spaces', 'i said', 'The review says what I said'],
    ['why did you delete the fixture?', 'why did you', 'why did the build fail?'],
    ['you forgot the changelog', 'you forgot', 'you can forget the changelog'],
    ["that's wrong, the port is 80", "that's wrong", "that's right, the port is 80"],
    ['not what I asked for', 'not what', 'not sure what to pick'],
    ['what are you doing', 'what are you doing', 'what are the options'],
    ['ok, why did you push', 'why did you', 'ok, why did it push'],
    ['[Image #1] I said a wider column', 'i said', '[Image #1] a wider column'],
    ["no, that's wrong", "that's wrong", 'no'],
    ['stop, I said two spaces', 'i said', 'stop the server'],
  ])('takes %j for an objection, also as the answer to a question', (turn, phrase, other) => {
    for (const asked of [false, true]) {
      expect(correctionPhrase(turn, asked)?.toLowerCase(), turn).toBe(phrase);
      expect(correctionPhrase(other, asked), other).toBeNull();
    }
  });

  it.each([
    ['no, use the other branch', 'no'],
    ['no, wait for the review', 'no'],
    ['Nope. Use the other branch', 'nope'],
    ["don't touch the lock file", "don't"],
    ["ok, don't push yet", "don't"],
    ['never push to main', 'never'],
  ])('takes %j for a correction only when the agent asked nothing', (turn, phrase) => {
    expect(correctionPhrase(turn, false)?.toLowerCase()).toBe(phrase);
    expect(correctionPhrase(turn, true)).toBeNull();
  });

  it.each([
    'no', 'No.', 'no!\n', "don't forget the changelog", "ok, don't worry about it", "don't understand this error",
    'never mind, I found it', "don't you think it is slow?", 'don’t you think it is slow?', 'don’t forget the changelog', 'nothing else', 'nevertheless it works', 'stop the server', 'ok, stop the server', '',
  ])('takes %j for no correction', (turn) => {
    expect(correctionPhrase(turn, false)).toBeNull();
  });

  it.each(["that's wrong", "why didn't you ask", "I didn't ask for that", "you didn't run it", "don't push"])(
    'reads a curly apostrophe like a straight one in %j',
    (turn) => {
      const curly = turn.replaceAll("'", '’');
      expect(correctionPhrase(turn, false)).not.toBeNull();
      expect(correctionPhrase(curly, false)?.replaceAll('’', "'")).toBe(correctionPhrase(turn, false));
    },
  );
});
