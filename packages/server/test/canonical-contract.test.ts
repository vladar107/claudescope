import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'claudescope-contract-'));
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const { connectors } = await import('../src/connectors/registry.js');
const { CANONICAL_COLUMNS } = await import('../src/connectors/canonical.js');

const EXTRA = ['message_id', 'forked_from_session_id', 'entrypoint'];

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
  const expected = [...Object.keys(CANONICAL_COLUMNS), ...EXTRA].sort();

  it.each(connectors.map((c) => c.id))('%s', (id) => {
    const c = connectors.find((x) => x.id === id)!;
    const sql = c.eventsProjectionSql('/tmp/does-not-exist/session.jsonl');
    expect(selectedColumns(sql).sort()).toEqual(expected);
  });
});

describe('CANONICAL_COLUMNS matches the events table it feeds', () => {
  it('names only columns that exist in the events schema', async () => {
    const { SCHEMA_DDL } = await import('../src/db/schema.js');
    const eventsDdl = SCHEMA_DDL.find((d) => d.includes('CREATE TABLE IF NOT EXISTS events'))!;
    for (const col of [...Object.keys(CANONICAL_COLUMNS), ...EXTRA]) {
      expect(eventsDdl, `events is missing '${col}'`).toMatch(new RegExp(`\\b${col}\\b`));
    }
  });
});

process.on('exit', () => rmSync(work, { recursive: true, force: true }));
