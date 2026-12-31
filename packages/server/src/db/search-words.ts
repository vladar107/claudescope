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

const inJs = (pattern: string, flags: string): RegExp =>
  new RegExp(pattern.replace(/\\p\{(Han|Hiragana|Katakana)\}/g, String.raw`\p{Script=$1}`), flags);

/** Finds the same words as `wordsSql`, with their positions. */
export const WORD_PATTERN = inJs(`${LATIN_WORD}|${OTHER_WORD}`, 'gu');
const OTHER_PATTERN = inJs(OTHER_WORD, 'u');

/**
 * The words of `text` as they are written there. With a `query` that holds only Latin words, no other words of
 * `text` can match it, and leaving them out saves most of the time.
 */
export function wordsSql(text: string, query?: string): string {
  const latinOnly = query !== undefined && !OTHER_PATTERN.test(query);
  return `regexp_extract_all(${text}, '${latinOnly ? LATIN_WORD : `${LATIN_WORD}|${OTHER_WORD}`}')`;
}

// strip_accents turns "й" into "и", and the Russian stemmer then misses the endings that have it.
// A word never holds the "-" that stands in for it.
export function plainWordSql(word: string): string {
  return `replace(strip_accents(replace(nfc_normalize(lower(${word})), 'й', '-')), '-', 'й')`;
}

export function termSql(plainWord: string): string {
  return `CASE WHEN regexp_matches(${plainWord}, '[Ѐ-ԯ]') THEN stem(${plainWord}, 'russian') ELSE stem(${plainWord}, 'porter') END`;
}
