import { beforeAll, describe, expect, it } from 'vitest';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { plainWordSql, WORD_PATTERN, wordsSql } from '../src/db/search-words.js';

let conn: DuckDBConnection;

beforeAll(async () => {
  conn = await (await DuckDBInstance.create(':memory:')).connect();
});

async function wordsInDuckDb(texts: string[], query?: string): Promise<string[][]> {
  const list = texts.map((t) => `'${t.replace(/'/g, "''")}'`).join(', ');
  const result = await conn.run(`SELECT ${wordsSql('text', query)} AS words FROM (SELECT unnest([${list}]) AS text, unnest(range(${texts.length})) AS n) ORDER BY n`);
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

  it('for a query with only Latin words are the Latin ones of all its words, and for any other query all', async () => {
    const texts = mixedTexts();
    const all = await wordsInDuckDb(texts);
    const latin = all.map((words) => words.filter((word) => /^[0-9A-Za-zÀ-ʯḀ-ỿ]/.test(word)));
    const found = await wordsInDuckDb(texts, "'Café, v2 42º?'");
    expect(texts.filter((_, n) => found[n]!.join('|') !== latin[n]!.join('|'))).toEqual([]);
    for (const query of ['deploy привет', 'deploy部署', 'ﬁ']) expect(wordsSql('text', query), query).toBe(wordsSql('text'));
  });

  it('are all Latin or all not when they are the same word in the index', async () => {
    // Otherwise a query with only Latin words would match a word that its snippet does not mark.
    const result = await conn.run(`
      SELECT plain, string_agg(ch, ' ' ORDER BY ch) AS chars
      FROM (
        SELECT ch, ${plainWordSql('ch')} AS plain, len(${wordsSql('ch', 'x')}) > 0 AS latin
        FROM (SELECT chr(n::INTEGER) AS ch FROM range(1, 1114112) t(n) WHERE n NOT BETWEEN 55296 AND 57343)
        WHERE len(${wordsSql('ch')}) > 0
      )
      WHERE plain <> ''
      GROUP BY plain
      HAVING count(DISTINCT latin) > 1`);
    expect(await result.getRowObjectsJson()).toEqual([]);
  });
});
