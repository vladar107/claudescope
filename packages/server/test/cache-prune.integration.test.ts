import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'claudescope-cacheprune-'));
const home = join(work, 'home');
const codexDir = join(work, 'codex');

process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = home;

const SECRET = 'sk-cache-prune-must-not-outlive-the-source-9f2b';
const ts = (s: number) => new Date(Date.UTC(2026, 2, 1, 10, 0, s)).toISOString();
const codexCache = join(home, 'cache', 'codex');

function writeRollout(name: string, sessionId: string, secret: string): string {
  const dir = join(codexDir, '2026', '03', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-03-01T10-00-00-${name}.jsonl`);
  writeFileSync(
    file,
    [
      { type: 'session_meta', timestamp: ts(0), payload: { id: sessionId, cwd: '/tmp/cacheproj', cli_version: '0.122.0', model_provider: 'openai', git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4', cwd: '/tmp/cacheproj' } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: secret }] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'noted' }] } },
      { type: 'event_msg', timestamp: ts(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } }, rate_limits: {} } },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  return file;
}

const cacheFiles = (): string[] => {
  try {
    return readdirSync(codexCache).filter((f) => f.endsWith('.ndjson')).sort();
  } catch {
    return [];
  }
};

const secretOnDisk = (): boolean =>
  cacheFiles().some((f) => readFileSync(join(codexCache, f), 'utf8').includes(SECRET));

let reindex: () => Promise<import('@claudescope/shared').ReindexResponse>;
let closeConnection: () => Promise<void>;
let fileA: string;
let fileB: string;

beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  fileA = writeRollout('aaaaaaaa-0000-4000-8000-00000000000a', 'codex-cache-a', SECRET);
  fileB = writeRollout('bbbbbbbb-0000-4000-8000-00000000000b', 'codex-cache-b', 'nothing secret here');

  ({ reindex } = await import('../src/data/indexing/index.js'));
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  await reindex();
});

afterAll(async () => {
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('a deleted session leaves no plaintext copy behind', () => {
  it('caches both sessions while they exist', () => {
    expect(cacheFiles()).toHaveLength(2);
    expect(secretOnDisk()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('writes cache files owner-only (0600)', () => {
    for (const f of cacheFiles()) {
      expect(statSync(join(codexCache, f)).mode & 0o777).toBe(0o600);
    }
  });

  it('prunes the cache entry when its source file is deleted', async () => {
    rmSync(fileA);
    await reindex();

    expect(cacheFiles()).toHaveLength(1);
    expect(secretOnDisk()).toBe(false);
    expect(readFileSync(join(codexCache, cacheFiles()[0]!), 'utf8')).toContain('codex-cache-b');
  });

  it('sweeps an orphan that no connector ever claimed', async () => {
    const orphan = join(codexCache, 'deadbeefdeadbeef.ndjson');
    writeFileSync(orphan, `{"session_id":"gone","text_content":"${SECRET}"}\n`);
    expect(existsSync(orphan)).toBe(true);

    await reindex();
    expect(existsSync(orphan)).toBe(false);
    expect(secretOnDisk()).toBe(false);
  });

  it('keeps the entry for a source that still exists', async () => {
    const before = cacheFiles();
    await reindex();
    await reindex();
    expect(cacheFiles()).toEqual(before);
    expect(existsSync(fileB)).toBe(true);
  });
});

describe('a connector whose discovery fails keeps its cache', () => {
  it('does not prune when discover() throws', async () => {
    const { connectors } = await import('../src/connectors/registry.js');
    const codex = connectors.find((c) => c.id === 'codex')!;
    const realDiscover = codex.discover;
    const before = cacheFiles();
    expect(before).toHaveLength(1);

    codex.discover = () => {
      throw new Error('transient source failure');
    };
    try {
      await reindex();
      expect(cacheFiles()).toEqual(before);
    } finally {
      codex.discover = realDiscover;
    }

    await reindex();
    expect(cacheFiles()).toEqual(before);
  });
});
