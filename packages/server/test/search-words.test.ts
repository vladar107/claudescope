import { beforeAll, describe, expect, it } from 'vitest';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { plainWordSql, termSql, WORD_PATTERN, wordEdges, wordsLikeTerms, wordsSql } from '../src/db/search-words.js';

let conn: DuckDBConnection;

beforeAll(async () => {
  conn = await (await DuckDBInstance.create(':memory:')).connect();
  // The global setup has installed it.
  await conn.run(`SET extension_directory = '${process.env.DUCKDB_EXTENSION_DIR!.replace(/'/g, "''")}'; LOAD fts;`);
});

async function wordsInDuckDb(texts: string[]): Promise<string[][]> {
  const list = texts.map((t) => `'${t.replace(/'/g, "''")}'`).join(', ');
  const result = await conn.run(`SELECT ${wordsSql('text')} AS words FROM (SELECT unnest([${list}]) AS text, unnest(range(${texts.length})) AS n) ORDER BY n`);
  return (await result.getRowObjectsJson()).map((r) => r.words as string[]);
}

const wordsInJs = (text: string): string[] => [...text.matchAll(WORD_PATTERN)].map((m) => m[0]);

/** Every sequence of three kinds of character. */
function mixedTexts(): string[] {
  const kinds = [
    'a', 'Z', '7', 'é', 'ß', 'ø', 'İ', 'ａ', 'ə', 'ﬁ', 'я', 'Й', 'ё', 'λ', 'ش', 'ש', 'ह', 'ท', '한', '\u1112', '部', '𠮷', 'か', 'カ', 'ー', '々',
    '٣', '²', '½', '①', 'µ', '𝒳', 'ª', 'º', 'ⁿ', 'ʰ', 'ᴬ', 'ₓ', 'ʼ', '\u0301', '\u0306', '\u3099', '\u093f', '\ufe0f', '\u200d', '🚀', ' ', '\n', '_', '-', "'",
  ];
  return kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => a + b + c)));
}

describe('the words of a text', () => {
  it.each([
    ['使用deploy部署', ['使', '用', 'deploy', '部', '署']],
    ['deploy를', ['deploy', '를']],
    ['src/app_2.ts, v2.10', ['src', 'app', '2', 'ts', 'v2', '10']],
    ['Die Straße', ['Die', 'Straße']],
    ['42º 1ª xⁿ Straßeʰ', ['42', '1', 'x', 'Straße']],
    ['5 метр² ½метра ①部', ['5', 'метр', 'метра', '部']],
    ['мир7мир', ['мир', '7', 'мир']],
    ['новы\u0438\u0306 cafe\u0301s', ['новы\u0438\u0306', 'cafe\u0301s']],
    ['か\u3099ひらカタ', ['か\u3099', 'ひ', 'ら', 'カ', 'タ']],
    ['?!… 🚀 —', []],
  ])('of %j are the same in DuckDB and in JavaScript', async (text, words) => {
    expect(wordsInJs(text)).toEqual(words);
    expect(await wordsInDuckDb([text])).toEqual([words]);
  });

  it('are the same in both for every sequence of three kinds of character', async () => {
    const texts = mixedTexts();
    const theirs = await wordsInDuckDb(texts);
    expect(theirs).toHaveLength(texts.length);
    expect(texts.filter((text, n) => wordsInJs(text).join('|') !== theirs[n]!.join('|'))).toEqual([]);
  });

  it('do not depend on the case or the accents of a letter', async () => {
    // Otherwise a query would find a word next to such a letter in only one of its forms.
    const result = await conn.run(`
      SELECT plain, string_agg(ch, ' ' ORDER BY ch) AS chars
      FROM (
        SELECT ch, ${plainWordSql('ch')} AS plain, len(${wordsSql("'a' || ch || 'a'")}) = 1 AS joined
        FROM (SELECT chr(n::INTEGER) AS ch FROM range(1, 1114112) t(n) WHERE n NOT BETWEEN 55296 AND 57343)
        WHERE len(${wordsSql('ch')}) > 0
      )
      WHERE plain <> ''
      GROUP BY plain
      HAVING count(DISTINCT joined) > 1`);
    expect(await result.getRowObjectsJson()).toEqual([]);
  });
});

describe('the words that can have a term', () => {
  /** The words among `texts` that would be left out. `s` has an empty term, but is a stop word and so never in the index. */
  async function leftOut(texts: string[]): Promise<string[]> {
    const words = [...new Set(texts.flatMap(wordsInJs))];
    const list = words.map((w) => `'${w}'`).join(', ');
    const result = await conn.run(`
      SELECT word, ${termSql('plain')} AS term
      FROM (SELECT word, ${plainWordSql('word')} AS plain FROM (SELECT unnest([${list}]) AS word))
      WHERE plain NOT IN ('', 's')`);
    const rows = (await result.getRowObjectsJson()) as { word: string; term: string }[];
    expect(rows.length).toBeGreaterThan(words.length / 2);
    return rows.filter(({ word, term }) => !wordsLikeTerms(word, [term]).some((w) => w.word === word)).map(({ word, term }) => `${word} (${term})`);
  }

  it('are never without a word that has it, whatever character the word starts with', async () => {
    const chars: string[] = [];
    for (let n = 1; n < 0x110000; n += 1) {
      const ch = n >= 0xd800 && n <= 0xdfff ? '' : String.fromCodePoint(n);
      // Those of Chinese and Korean have no case, accent or stem, and are most of all.
      if (/[\p{L}\p{N}\p{M}]/u.test(ch) && !/[\p{Script=Han}가-힣]/u.test(ch)) chars.push(ch);
    }
    expect(await leftOut(chars.flatMap((ch) => [ch, `${ch}ings`, `${ch}иями`]))).toEqual([]);
  });

  it('are never without a word that has it, for every sequence of three kinds of character', async () => {
    expect(await leftOut(mixedTexts())).toEqual([]);
  });

  it.each([
    ['deploying', 'Deploy, deployed: DEPLOYS dé\u0301ploy', ['Deploy', 'deployed', 'DEPLOYS', 'dé\u0301ploy']],
    ['новый', 'НОВЫЙ новая но\u0301вы\u0438\u0306', ['НОВЫЙ', 'новая', 'но\u0301вы\u0438\u0306']],
    ['Йод', '\u0438\u0306од ЙОДА \u0418\u0306ОД', ['\u0438\u0306од', 'ЙОДА', '\u0418\u0306ОД']],
    ['ёлка', 'елка Ёлки \u0415\u0308ЛКОЙ', ['елка', 'Ёлки', '\u0415\u0308ЛКОЙ']],
    ['info', 'İnfo INFO i\u0307nfo', ['İnfo', 'INFO', 'i\u0307nfo']],
    ['Ωmega', '\u2126 ωμέγα', ['\u2126', 'ωμέγα']],
  ])('has for a text every form of %j', async (query, text, forms) => {
    const result = await conn.run(`SELECT ${termSql('plain')} AS term FROM (SELECT ${plainWordSql(`'${query}'`)} AS plain)`);
    const [{ term }] = (await result.getRowObjectsJson()) as [{ term: string }];
    const words = new Set(wordsLikeTerms(text, ['unrelated', term]).map((w) => w.word));
    expect(forms.filter((form) => !words.has(form))).toEqual([]);
  });
});

describe('the edges of a phrase', () => {
  /** Whether `phrase` is somewhere in `text` with neither of its ends inside a word. */
  function standsWhole(text: string, phrase: string): boolean {
    const words = [...text.matchAll(WORD_PATTERN)].map((m) => [m.index, m.index + m[0].length] as const);
    const cuts = (at: number): boolean => words.some(([start, end]) => start < at && at < end);
    for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
      if (!cuts(at) && !cuts(at + phrase.length)) return true;
    }
    return false;
  }

  it('match only where it cuts no word, for every sequence of three kinds of character', async () => {
    const quoted = (text: string): string => `'${text.replace(/'/g, "''")}'`;
    const texts = [...new Set(mixedTexts().map((text) => text.toLowerCase()))];
    await conn.run(`CREATE TEMP TABLE texts AS SELECT unnest([${texts.map(quoted).join(', ')}]) AS text`);
    // A mark alone is no character that a query starts with.
    const single = [...new Set(texts.flatMap((text) => [...text]))].filter((ch) => !/^\p{M}/u.test(ch));
    const wrong: string[] = [];
    for (const phrase of [...single, 'a\u0301', 'я\u0306', 'か\u3099', '7я', 'я7', '7部', '部7', '-7', '7-']) {
      const { before, after } = wordEdges(phrase);
      const result = await conn.run(`
        SELECT text, regexp_matches(text, '${before}' || regexp_escape(${quoted(phrase)}) || '${after}') AS whole
        FROM texts WHERE contains(text, ${quoted(phrase)})`);
      const rows = await result.getRowObjectsJson();
      const row = rows.find((r) => r.whole !== standsWhole(String(r.text), phrase));
      if (row) wrong.push(`${JSON.stringify(phrase)} in ${JSON.stringify(row.text)}: ${String(row.whole)}`);
    }
    expect(wrong).toEqual([]);
  });
});
