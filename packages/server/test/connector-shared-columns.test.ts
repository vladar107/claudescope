import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { envDir, sandboxHome } from './golden-fixtures/shared.js';
import { readTable, type Row } from './golden.js';

sandboxUser();

const { connectors } = await import('../src/connectors/registry.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const withoutModels = (json: string): string =>
  json.replace(/"(model|modelID|model_id|request_model|newModel|current_model_id)":( ?)"[^"]*"/g, '"$1":$2""');

function forgetModels(): void {
  for (const entry of readdirSync(sandboxHome(), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.jsonl?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    writeFileSync(path, withoutModels(readFileSync(path, 'utf8')));
  }
  const db = new DatabaseSync(join(envDir('OPENCODE_DATA_DIR'), 'opencode.db'));
  for (const { id, data } of db.prepare('SELECT id, data FROM message').all()) {
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(withoutModels(String(data)), id!);
  }
  db.close();
}

const rowsOf = new Map<string, Row[]>();

beforeAll(async () => {
  writeAgents();
  forgetModels();
  for (const connector of connectors) {
    const rows: Row[] = [];
    for (const { path } of connector.roots().flatMap((root) => connector.discover(root))) {
      await connector.prepare?.(path);
      rows.push(...(await readTable(connector.eventsProjectionSql(path), 'uuid')));
    }
    rowsOf.set(connector.id, rows);
  }
});
afterAll(() => closeConnection());

describe.each(connectors.map((c) => c.id))('%s', (id) => {
  it('leaves the model of a response NULL when the transcript names none', () => {
    const models = rowsOf.get(id)!.filter((r) => r.type === 'assistant').map((r) => r.model);
    expect(models).toContain(null);
    expect(models).not.toContain('');
  });

  it('stores empty text, never NULL, for a message without prose', () => {
    const rows = rowsOf.get(id)!;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => typeof r.text_content !== 'string')).toEqual([]);
  });
});

it('names no skill for a Claude Code Skill call whose name holds a comma', () => {
  const row = rowsOf.get('claude-code')!.find((r) => r.uuid === 'cc-a5')!;
  expect(String(row.tool_names).split(',')).toContain('Skill');
  expect(row.skill_names).toBe('');
});
