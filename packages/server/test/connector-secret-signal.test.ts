import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionDetailResponse } from '@claudescope/shared';
import { anthropicKey, chars, FAKE_SECRETS, githubToken } from '../../shared/test/fake-secrets.js';
import { closeDatabaseCopies } from './close-database-copies.js';
import { rollout } from './connector-fixtures/codex.js';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { envDir, sandboxHome } from './golden-fixtures/shared.js';
import { at } from './helpers.js';
import { bootApp, scanAll, type App, type Row } from './index-upgrade-fixture.js';

sandboxUser();

// What a tool was called with, and what one answered with success, in the fixture of each agent.
const CALLS: Record<string, { input: string; output: string }> = {
  'claude-code': { input: 'npx vitest run', output: 'two docs' },
  codex: { input: 'npm test', output: 'cave.md' },
  junie: { input: 'npm run format', output: 'mapped' },
  pi: { input: 'npm run build', output: 'both done' },
  opencode: { input: 'sleep 99', output: 'cave.md' },
  copilot: { input: 'yarn test', output: 'cave.md' },
  antigravity: { input: '"make"', output: 'written' },
  grok: { input: 'npm run build', output: 'skill loaded' },
  freehand: { input: 'poetry install', output: '# now' },
};
// What each format keeps of a compaction, or null when it records no summary.
const SUMMARIES: Record<string, { text: string; place: string } | null> = {
  'claude-code': { text: 'This session is being continued from a previous conversation.', place: 'user' },
  codex: { text: 'Rates were added.', place: 'other' },
  pi: { text: 'Parser tuned.', place: 'other' },
  antigravity: { text: 'A map was added.', place: 'other' },
  copilot: null,
  freehand: null,
};
const SOURCES: Record<string, string> = {
  'claude-code': 'CLAUDE_PROJECTS_DIR', codex: 'CODEX_SESSIONS_DIR', junie: 'JUNIE_SESSIONS_DIR', pi: 'PI_SESSIONS_DIR',
  opencode: 'OPENCODE_DATA_DIR', copilot: 'COPILOT_SESSIONS_DIR', antigravity: 'ANTIGRAVITY_CLI_DIR', grok: 'GROK_SESSIONS_DIR',
  freehand: 'FREEHAND_SESSIONS_DIR',
};

const [STRIPE] = FAKE_SECRETS['stripe-key'] as [string];
const [NPM] = FAKE_SECRETS['npm-token'] as [string];
const [AWS] = FAKE_SECRETS['aws-key-id'] as [string];

// Far from both ends, where a connector could cut a long output.
const LINE = 'one more word of output, ';
const LONG_OUTPUT = `${LINE.repeat(3_000)}${anthropicKey()} ${LINE.repeat(3_000)}`;

function leakInto(id: string): number {
  let changes = 0;
  const { input, output } = CALLS[id]!;
  const leak = (text: string): string => {
    const quote = input.startsWith('"') ? '"' : '';
    const out = text.replaceAll(input, `${quote}curl -H token:${githubToken()} api.test${quote}`).replaceAll(output, LONG_OUTPUT);
    if (out !== text) changes += 1;
    const summary = SUMMARIES[id]?.text;
    return summary ? out.replaceAll(summary, `${summary} The key is ${STRIPE}.`) : out;
  };
  if (id === 'opencode') {
    const db = new DatabaseSync(join(envDir('OPENCODE_DATA_DIR'), 'opencode.db'));
    for (const row of db.prepare('SELECT id, data FROM part').all()) {
      db.prepare('UPDATE part SET data = ? WHERE id = ?').run(leak(String(row.data)), row.id!);
    }
    db.close();
    return changes;
  }
  for (const entry of readdirSync(envDir(SOURCES[id]!), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(jsonl?|txt)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    writeFileSync(path, leak(readFileSync(path, 'utf8')));
  }
  return changes;
}

const picture = `data:image/png;base64,${chars(2_000)}/${AWS}/${chars(2_000)}`;
const image = (url: string): object => ({ type: 'input_image', image_url: url });
const writeImages = (): Promise<unknown> => {
  const said = (...content: object[]): object => ({ type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content } });
  return rollout('019f9999-aaaa-7bbb-8ccc-0000000000aa', [
    { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-images', cwd: '/tmp/images' } },
    { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
    said({ type: 'input_text', text: 'what is this?' }, image(picture)),
    said({ type: 'input_text', text: `${picture} and the key ${AWS}` }),
  ]);
};

let app: App;
let ids: string[] = [];
const FOUND = `
  SELECT f.connector_id, s.kind, s.place, s.masked, s.session_id, s.uuid, count(*) AS n
  FROM secret_findings s JOIN files f ON f.path = s.file_path GROUP BY ALL ORDER BY ALL`;
let found: Row[] = [];
const of = (id: string): Row[] => found.filter((r) => r.connector_id === id);

beforeAll(async () => {
  writeAgents();
  app = await bootApp(600_000, (connectors) => {
    ids = connectors.map((c) => c.id);
  });
  for (const id of ids) expect(leakInto(id), id).toBeGreaterThan(0);
  await writeImages();
  await app.reindex();
  await scanAll(app);
  found = await app.rows(FOUND);
}, 120_000);
afterAll(() => app.close());

it('has the calls of every registered connector', () => {
  expect(Object.keys(CALLS).sort()).toEqual([...ids].sort());
});

describe.each(Object.keys(CALLS))('%s', (id) => {
  it('finds a secret in a tool input', () => {
    expect([...new Set(of(id).filter((r) => r.kind === 'github-token').map((r) => r.place))]).toEqual(['tool_input']);
  });

  it('finds a secret in the middle of a long output of a tool that succeeded', () => {
    expect([...new Set(of(id).filter((r) => r.kind === 'anthropic-key').map((r) => r.place))]).toEqual(['tool_output']);
  });

  it('names the message that holds it, in a session that the index has', async () => {
    expect(of(id).length).toBeGreaterThan(0);
    for (const { session_id: session, uuid } of of(id)) {
      const known = `SELECT session_id, uuid FROM events UNION ALL SELECT session_id, uuid FROM compactions`;
      expect(await app.rows(`SELECT count(*) > 0 AS known FROM (${known}) WHERE session_id = '${session}' AND uuid = '${uuid}'`)).toEqual([{ known: true }]);
    }
  });

  it('keeps the value out of the tables of the scan', () => {
    for (const secret of [githubToken(), anthropicKey()]) expect(JSON.stringify(of(id))).not.toContain(secret);
  });
});

describe('the summary of a compaction', () => {
  it('is known for every connector whose sessions show compactions', async () => {
    const { connectorsWithCompactionSignal } = await import('../src/data/agents/capabilities.js');
    expect(Object.keys(SUMMARIES).sort()).toEqual([...connectorsWithCompactionSignal()].sort());
  });

  it.each(Object.keys(SUMMARIES).filter((id) => SUMMARIES[id]))('is scanned (%s)', (id) => {
    expect([...new Set(of(id).filter((r) => r.kind === 'stripe-key').map((r) => r.place))]).toEqual([SUMMARIES[id]!.place]);
  });

  // Fails when a format begins to record one.
  it.each(Object.keys(SUMMARIES).filter((id) => !SUMMARIES[id]))('is not in the thread either (%s)', async (id) => {
    const server = Fastify();
    await (await import('../src/routes/index.js')).registerRoutes(server);
    const compactions: unknown[] = [];
    for (const { session_id: session } of await app.rows(`SELECT DISTINCT session_id FROM files WHERE connector_id = '${id}'`)) {
      const page = (await server.inject(`/api/sessions/${String(session)}`)).json() as SessionDetailResponse;
      compactions.push(...page.thread.flatMap((item) => (item.compaction ? [item.compaction] : [])));
    }
    await server.close();
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions.filter((c) => (c as { summary?: string }).summary)).toEqual([]);
  });
});

it('takes no image for text, unless there is text beside it (codex)', () => {
  expect(of('codex').filter((r) => r.kind === 'aws-key-id')).toMatchObject([{ session_id: 'codex-images', place: 'user', n: 1 }]);
});

/** Changes every row of the caches, and returns how many files that were. */
function rewriteCaches(change: (row: Row) => Row): number {
  closeDatabaseCopies();
  let rewritten = 0;
  for (const entry of readdirSync(join(envDir('CLAUDESCOPE_HOME'), 'cache'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => change(JSON.parse(l) as Row));
    writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    rewritten += 1;
  }
  return rewritten;
}

describe('the caches of the connectors that write one', () => {
  const cached = Object.keys(CALLS).filter((id) => id !== 'claude-code');
  const stale = [{ place: 'other', strings: [NPM] }];
  let events: Row[] = [];
  let indexed: Row[] = [];
  const index = async (): Promise<Row[][]> =>
    [await app.rows('SELECT * FROM events ORDER BY ALL'), await app.rows('SELECT path, indexed_at FROM files ORDER BY path')];

  beforeAll(async () => {
    [events, indexed] = (await index()) as [Row[], Row[]];
  });

  async function scanAgain(): Promise<void> {
    await app.close();
    app = await bootApp(600_000);
    expect((await app.reindex()).reindexed).toBe(0);
    await scanAll(app);
    expect(await index()).toEqual([events, indexed]);
  }

  it('start every row with the revision of their texts', () => {
    const revisions = new Set<string>();
    expect(rewriteCaches((row) => {
      revisions.add(`${Object.keys(row)[0]} ${typeof row.scan_revision}`);
      return row;
    })).toBeGreaterThan(cached.length - 1);
    expect([...revisions]).toEqual(['scan_revision number']);
  });

  it('are read as they are when only the patterns changed', async () => {
    rewriteCaches((row) => ({ ...row, scan_texts: stale }));
    await app.run(`UPDATE secret_scans SET revision = 'earlier'`);
    await scanAgain();
    const kinds = await app.rows(`SELECT DISTINCT connector_id, kind FROM (${FOUND}) WHERE connector_id <> 'claude-code' ORDER BY ALL`);
    expect(kinds).toEqual([...cached].sort().map((id) => ({ connector_id: id, kind: 'npm-token' })));
  }, 120_000);

  it.each<[string, (row: Row) => Row]>([
    ['another revision', (row) => ({ ...row, scan_revision: Number(row.scan_revision) + 1 })],
    ['another revision that starts with the same digits', (row) => ({ ...row, scan_revision: Number(`${row.scan_revision}0`) })],
    ['no revision', ({ scan_revision: _, ...row }) => row],
    ['no revision and no texts, as before the scan', ({ scan_revision: _, scan_texts: __, ...row }) => row],
  ])('are prepared again with %s', async (_, change) => {
    rewriteCaches((row) => change({ ...row, ...(row.scan_texts ? { scan_texts: stale } : {}) }));
    await app.run(`UPDATE secret_scans SET revision = 'earlier'`);
    await scanAgain();
    expect(await app.rows(FOUND)).toEqual(found);
  }, 120_000);

  it('are prepared again from an index of an earlier version, which has no table of the scan', async () => {
    await app.run('DROP TABLE secret_findings');
    await app.run('DROP TABLE secret_scans');
    rewriteCaches(({ scan_revision: _, scan_texts: __, ...row }) => row);
    await scanAgain();
    expect(await app.rows(FOUND)).toEqual(found);
  }, 120_000);
});
