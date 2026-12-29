import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { searchScoresSql } from '../src/db/search-index.js';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { bootApp, reload, type App, type Row } from './index-upgrade-fixture.js';

sandboxUser();
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const WHOLE = 600_000;
const boot = (sliceMs: number, codexRevision = 1): Promise<App> =>
  bootApp(sliceMs, (connectors) => {
    connectors.find((c) => c.id === 'codex')!.indexRevision = codexRevision;
  });

const schemaOf = async (app: App): Promise<Row[][]> => [
  await app.rows(`
    SELECT table_name, column_name, column_index, data_type, column_default, is_nullable FROM duckdb_columns()
    WHERE schema_name = 'main' AND database_name = current_database() ORDER BY table_name, column_index`),
  await app.rows(`
    SELECT table_name, index_name, sql FROM duckdb_indexes()
    WHERE schema_name = 'main' AND database_name = current_database() ORDER BY index_name`),
];

const ranked = (word: string): string => `
  SELECT DISTINCT session_id FROM events JOIN (${searchScoresSql(`'${word}'`, false)}) USING (doc_id) ORDER BY session_id`;

const warnings = () => vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n');

let fresh: Record<string, Row[]>;
let freshSchema: Row[][];
let app: App;

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeWorld();
  // More of the same shape; one stays, because a mirrored copy loses to it.
  const projects = process.env.CLAUDE_PROJECTS_DIR!;
  for (const path of readdirSync(projects, { recursive: true, encoding: 'utf8' })) {
    if (/cc-habit-[^2]\.jsonl$/.test(path)) rmSync(join(projects, path));
  }
  app = await boot(WHOLE);
  await app.reindex();
  fresh = await app.contents();
  freshSchema = await schemaOf(app);
});
afterAll(async () => {
  await app.close();
  vi.restoreAllMocks();
});

describe('an index another version of the app built', () => {
  it('serves its sessions at once in the current schema, and reads every file again to the content of a fresh build', async () => {
    for (const { index_name: name } of freshSchema[1]!) await app.run(`DROP INDEX "${String(name)}"`);
    await app.run('ALTER TABLE events DROP COLUMN nested_tool_names');
    await app.run('ALTER TABLE events DROP COLUMN tool_error_count');
    await app.run(`ALTER TABLE events ADD COLUMN retired VARCHAR DEFAULT 'x'`);
    await app.run('ALTER TABLE sessions DROP COLUMN surface');
    await app.run('ALTER TABLE compactions ALTER pre_tokens TYPE VARCHAR');
    await app.run('DROP TABLE shadowed_sessions');
    await app.run('CREATE INDEX idx_events_ts ON events (uuid)');
    await app.run('CREATE INDEX idx_retired ON events (role)');
    await app.run(`UPDATE events SET tool_names = 'Outdated', output_tokens = 1`);
    await app.run(`UPDATE sessions SET title = 'old ' || title`);
    await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    const sessions = await app.rows('SELECT id, title, project_cwd, total_tokens FROM sessions ORDER BY id');
    const found = await app.rows(ranked('login'));
    expect(found.length).toBeGreaterThan(0);
    await app.close();

    vi.mocked(console.warn).mockClear();
    app = await boot(WHOLE);

    expect(await app.rows('SELECT id, title, project_cwd, total_tokens FROM sessions ORDER BY id')).toEqual(sessions);
    expect(warnings()).not.toContain('discarding');
    expect(await schemaOf(app)).toEqual(freshSchema);
    expect(await app.rows('SELECT DISTINCT nested_tool_names, tool_error_count, tool_names FROM events')).toEqual([
      { nested_tool_names: '', tool_error_count: null, tool_names: 'Outdated' },
    ]);
    expect(await app.rows(ranked('login'))).toEqual(found);
    const files = fresh.files!.map((f) => String(f.path)).sort();
    expect(await app.outdated()).toEqual(files);

    expect(app.isIndexReady()).toBe(false);
    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(app.isIndexReady()).toBe(true);
    expect(app.hasOutdatedFiles()).toBe(true);
    expect(await app.outdated()).toEqual(files);
    expect(await app.rows('SELECT id FROM sessions ORDER BY id')).toEqual(sessions.map(({ id }) => ({ id })));

    expect(await app.reindex()).toMatchObject({ reindexed: files.length, failed: 0 });
    expect(app.hasOutdatedFiles()).toBe(false);
    expect(await app.outdated()).toEqual([]);
    expect(await app.contents()).toEqual(fresh);
  });
});

describe('a connector with another index revision', () => {
  it('has its own files read again and no others, once, also when a restart cuts the reload in half', async () => {
    await app.run(`UPDATE events SET tool_names = 'Outdated'`);
    const codex = (await app.rows(`SELECT path FROM files WHERE connector_id = 'codex' ORDER BY path`)).map((r) => String(r.path));
    expect(codex.length).toBeGreaterThan(2);
    const others = `SELECT path, indexed_at FROM files WHERE connector_id <> 'codex' ORDER BY path`;
    const untouched = await app.rows(others);
    await app.close();

    app = await boot(0, 2);
    await app.reindex();
    expect(await app.outdated()).toEqual(codex);
    let left = codex;
    for (let n = 0; n < codex.length && left.length === codex.length; n++) {
      await app.reindex();
      left = await app.outdated();
    }
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(codex.length);
    await app.close();

    app = await boot(WHOLE, 2);
    await app.reindex();
    expect(await app.outdated()).toEqual(left);
    expect(await reload(app)).toBe(1);
    expect(await app.outdated()).toEqual([]);
    expect(await app.rows(others)).toEqual(untouched);
    const stale = await app.rows(`
      SELECT DISTINCT f.connector_id FROM events e JOIN files f ON f.path = e.file_path WHERE e.tool_names = 'Outdated' ORDER BY 1`);
    expect(stale.length).toBeGreaterThan(3);
    expect(stale).not.toContainEqual({ connector_id: 'codex' });
    await app.close();

    app = await boot(WHOLE, 2);
    await app.reindex();
    expect(app.hasOutdatedFiles()).toBe(false);
  });
});
