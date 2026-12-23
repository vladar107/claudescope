import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';

const work = mkdtempSync(join(tmpdir(), 'claudescope-contract-'));
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const { connectors } = await import('../src/connectors/registry.js');
const { PROJECTED_COLUMNS } = await import('../src/db/event-columns.js');

const projectedNames = PROJECTED_COLUMNS.map((c) => c.name);

function selectedColumns(sql: string): string[] {
  const flat = sql.replace(/\s+/g, ' ');
  const start = flat.indexOf('SELECT ') + 7;
  let depth = 0;
  let end = flat.length;
  for (let i = start; i < flat.length; i++) {
    const ch = flat[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && flat.startsWith(' FROM ', i)) {
      end = i;
      break;
    }
  }
  const body = flat.slice(start, end);
  const out: string[] = [];
  depth = 0;
  let cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((expr) => {
    const e = expr.trim();
    const aliased = /\sAS\s+([A-Za-z_][\w]*)$/i.exec(e);
    if (aliased) return aliased[1]!.toLowerCase();
    return (e.split('.').pop() ?? e).toLowerCase();
  });
}

describe('every connector projects exactly the canonical columns', () => {
  const expected = [...projectedNames].sort();

  it.each(connectors.map((c) => c.id))('%s', (id) => {
    const c = connectors.find((x) => x.id === id)!;
    const sql = c.eventsProjectionSql('/tmp/does-not-exist/session.jsonl');
    expect(selectedColumns(sql).sort()).toEqual(expected);
  });
});

function eventRowFields(): string[] {
  const file = join(import.meta.dirname, '../src/db/event-columns.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const row = source.statements.find((s) => ts.isInterfaceDeclaration(s) && s.name.text === 'EventRow');
  return (row as ts.InterfaceDeclaration).members.map((m) => m.name!.getText());
}

describe('EventRow', () => {
  // A column only in the DDL is stored as its default, and a field only on EventRow is dropped, both silently.
  it('has exactly the events columns a connector fills', () => {
    expect(eventRowFields().sort()).toEqual([...projectedNames].sort());
  });
});

process.on('exit', () => rmSync(work, { recursive: true, force: true }));
