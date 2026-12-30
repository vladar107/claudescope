const UNSPACED = String.raw`\p{Han}\p{Hiragana}\p{Katakana}`;
// As ranges, because \p{Latin} and \p{M} take DuckDB milliseconds to compile in every query.
// A letter needs its other case in here too, or a query would match a word in only one of them.
const LATIN = 'A-Za-zÀ-ÖØ-öø-ʯḀ-ỿⱠ-ⱻⱾⱿ\u1d79-\u1d9a\u212a\u212b\ua77d\ua78b-\ua7ca\uab53';
const NOT_OTHER = String.raw`${LATIN}0-9${UNSPACED}\p{Lm}\p{No}ªº`;

// Raised letters and digits are in no word: "42º" holds "42", and "м²" holds "м".
// Latin letters and digits are a word of their own, also when another script touches them, as in "使用deploy".
const LATIN_WORD = `[${LATIN}0-9][${LATIN}0-9\u0300-\u036f]*`;
// Chinese and Japanese have no spaces between words, so each of their characters is one.
const OTHER_WORD = String.raw`[${UNSPACED}]\p{M}*|(?:[^\P{L}${NOT_OTHER}]|[^\P{N}${NOT_OTHER}]|\p{M})+`;

/** Finds the same words as `wordsSql`, with their positions. */
export const WORD_PATTERN = new RegExp(
  `${LATIN_WORD}|${OTHER_WORD}`.replace(/\\p\{(Han|Hiragana|Katakana)\}/g, String.raw`\p{Script=$1}`),
  'gu',
);

/** The words of `text` as they are written there. */
export function wordsSql(text: string): string {
  return `regexp_extract_all(${text}, '${LATIN_WORD}|${OTHER_WORD}')`;
}

// strip_accents turns "й" into "и", and the Russian stemmer then misses the endings that have it.
// A word never holds the "-" that stands in for it.
export function plainWordSql(word: string): string {
  return `replace(strip_accents(replace(nfc_normalize(lower(${word})), 'й', '-')), '-', 'й')`;
}

export function termSql(plainWord: string): string {
  return `CASE WHEN regexp_matches(${plainWord}, '[Ѐ-ԯ]') THEN stem(${plainWord}, 'russian') ELSE stem(${plainWord}, 'porter') END`;
}

// Neither an accent nor a stemmer changes the first letter of a word.
function firstLetter(word: string): string {
  const plain = word.charCodeAt(0) < 128 ? word : word.normalize('NFD').replace(/\p{M}+/gu, '');
  return plain.charAt(0).toLowerCase();
}

export interface Word {
  word: string;
  start: number;
  end: number;
}

/** The words of `text` that can have one of `terms`, as finding the term of every word is slow. */
export function wordsLikeTerms(text: string, terms: string[]): Word[] {
  const letters = new Set(terms.map(firstLetter));
  const words: Word[] = [];
  for (const { 0: word, index } of text.matchAll(WORD_PATTERN)) {
    if (letters.has(firstLetter(word))) words.push({ word, start: index, end: index + word.length });
  }
  return words;
}
