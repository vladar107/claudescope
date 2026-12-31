import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findSecrets, SECRET_LINE_PATTERN } from '@claudescope/shared';
import { FAKE_SECRETS, pem, pemBody, pemHeader } from '../../shared/test/fake-secrets.js';

const dir = mkdtempSync(join(tmpdir(), 'claudescope-lines-'));
let conn: DuckDBConnection;
let files = 0;

beforeAll(async () => {
  conn = await (await DuckDBInstance.create(':memory:')).connect();
});
afterAll(() => {
  conn.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

/** Which lines DuckDB's own engine matches, read as raw JSON. */
async function matched(lines: string[]): Promise<boolean[]> {
  const path = join(dir, `${++files}.jsonl`);
  writeFileSync(path, `${lines.join('\n')}\n`);
  const reader = await conn.runAndReadAll(
    `SELECT regexp_matches(json::VARCHAR, $1) AS hit
     FROM read_ndjson_objects('${path}', format='newline_delimited', maximum_object_size=268435456)`,
    [SECRET_LINE_PATTERN],
  );
  const hits = reader.getRowObjects().map((r) => r.hit === true);
  expect(hits).toHaveLength(lines.length);
  return hits;
}

const AROUND: [string, (value: string) => string][] = [
  ['alone', (v) => v],
  ['after a line break', (v) => `x\n${v}\ny`],
  ['after a carriage return', (v) => `x\r${v}\r\ny`],
  ['after a tab', (v) => `x\t${v}\ty`],
  ['in quotes', (v) => `x "${v}" y`],
  ['after a backslash', (v) => `x\\${v}`],
  ['after a form feed', (v) => `x\f${v}\b`],
  ['after a control character', (v) => `x\u0001${v}\u001b[0m`],
  ['after an emoji', (v) => `x 🔑${v}🔑`],
  ['in JSON as text', (v) => JSON.stringify({ a: `x\n${v}`, b: [v] })],
  ['in JSON in JSON as text', (v) => JSON.stringify(JSON.stringify(`x\n${v}\n"${v}"`))],
];

const texts = Object.entries(FAKE_SECRETS).flatMap(([kind, values]) =>
  values.flatMap((value) => AROUND.map(([name, around]) => ({ kind, name, text: around(value) }))),
);
const variants = (texts: string[]) => texts.map((text) => ({ kind: 'variant', name: JSON.stringify(text.slice(0, 40)), text }));

/** Every text in which the exact patterns find something has to be on a line that the wide one matches. */
async function expectNothingMissed(cases: { kind: string; name: string; text: string }[], encode: (text: string) => string): Promise<number> {
  const holding = cases.filter(({ text }) => findSecrets(text).length > 0);
  const hits = await matched(holding.map(({ text }) => `{"type":"x","message":{"content":[{"text":${encode(text)}}]}}`));
  expect(holding.filter((_, n) => !hits[n]).map((c) => `${c.kind} ${c.name}`)).toEqual([]);
  return holding.length;
}

describe('the pattern for a line of JSON', () => {
  it.each(Object.keys(FAKE_SECRETS))('matches every line that holds a secret of the kind %s', async (kind) => {
    const cases = texts.filter((t) => t.kind === kind);
    // Without this, a text in which nothing is found would pass.
    const plain = cases.filter((c) => AROUND.findIndex(([name]) => name === c.name) < 5);
    expect(plain.filter(({ text }) => findSecrets(text).length === 0).map((c) => c.name)).toEqual([]);
    await expectNothingMissed(cases, (text) => JSON.stringify(text));
  });

  it('matches them also when all but plain characters are escaped', async () => {
    const ascii = (text: string): string =>
      JSON.stringify(text).replace(/[\u007f-\uffff<>&']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    expect(await expectNothingMissed(texts, ascii)).toBeGreaterThan(100);
  });

  it('matches odd forms of the longer secrets', async () => {
    const [bearer] = FAKE_SECRETS['bearer-token'];
    const [url] = FAKE_SECRETS['connection-string'];
    const token = bearer!.slice(7);
    const auth = bearer!.slice(0, 6);
    const inDiff = (key: string): string => key.split('\n').map((l) => `-${l}`).join('\n');
    const cases = variants([
      `${auth}\n${token}`, `${auth}\t${token}`, `${auth}\r\n  ${token}`, `${auth} \t \n${token}`,
      url!.replace('admin:', ':'), url!.replace('admin:', 'an%40admin:'), url!.replace('admin:', 'é:'), url!.replace('admin:', 'a:p&<>=\''),
      url!.replace('admin:', 'a:é\u0001'), url!.replace('db.example.com', '[::1]'),
      inDiff(pem()), pem().replaceAll('\n', '\\n'), pem().replaceAll('\n', '\r\n'), [pemHeader('RSA '), ...pemBody(4)].join('\n'),
      `${'x'.repeat(200_000)} ${bearer}`,
    ]);
    expect(await expectNothingMissed(cases, (text) => JSON.stringify(text))).toBeGreaterThan(8);
  });

  it('leaves out lines without anything like a secret', async () => {
    const lines = ['hello', 'https://example.com/a?b=c', 'task-list-of-the-day', '3f2a1b4c-1111-4222-8333-444455556666'];
    expect(await matched(lines.map((text) => JSON.stringify({ text })))).toEqual(lines.map(() => false));
  });
});
