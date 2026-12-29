import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isNonCorruptionOpenError } from '../src/db/duckdb.js';
import { SCHEMA_DDL, SCHEMA_VERSION } from '../src/db/schema.js';

const LOCK_CONFLICT =
  'IO Error: Could not set lock on file "/Users/u/.claudescope/index.duckdb": ' +
  'Conflicting lock is held in /opt/homebrew/bin/node (PID 66590) by user u. ' +
  'See also https://duckdb.org/docs/stable/connect/concurrency';

describe('isNonCorruptionOpenError', () => {
  it('never discards on a lock conflict — another process owns a healthy index', () => {
    expect(isNonCorruptionOpenError(new Error(LOCK_CONFLICT))).toBe(true);
  });

  it('never discards when the json/fts extensions cannot be installed', () => {
    const cases = [
      'HTTP Error: Failed to download extension "fts" at URL ' +
        '"http://extensions.duckdb.org/v1.5.3/osx_arm64/fts.duckdb_extension.gz" (HTTP 404)',
      'IO Error: Extension "json" not found. Extension "json" is an existing extension.',
      'Extension "fts" could not be loaded: the file was not found',
      "HTTP Error: HTTP GET error on " +
        "'http://extensions.duckdb.org/v1.5.3/linux_amd64/json.duckdb_extension.gz' (HTTP 403)",
      'IO Error: Could not establish connection to extensions.duckdb.org',
    ];
    for (const message of cases) {
      expect(isNonCorruptionOpenError(new Error(message)), message).toBe(true);
    }
  });

  it('never discards on an OS permission/disk failure, by code or by message', () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    expect(isNonCorruptionOpenError(denied)).toBe(true);
    expect(isNonCorruptionOpenError(Object.assign(new Error('x'), { code: 'EPERM' }))).toBe(true);
    const full = new Error("ENOSPC: no space left on device, write '/x/index.duckdb'");
    expect(isNonCorruptionOpenError(full)).toBe(true);
    // DuckDB names no code, only the system's own text.
    const inDuckDb = [
      'TransactionContext Error: Failed to commit: Cannot open file "/x/index.duckdb.wal": No space left on device',
      'IO Error: Could not write file "C:\\x\\index.duckdb": There is not enough space on the disk.\r\n',
    ];
    for (const message of inDuckDb) expect(isNonCorruptionOpenError(new Error(message)), message).toBe(true);
  });

  it('still rebuilds on the stale-schema sentinel and on real corruption', () => {
    const rebuildable = [
      'index schema is stale (expected v21); rebuilding',
      'IO Error: The file "/Users/u/.claudescope/index.duckdb" exists, ' +
        'but it is not a valid DuckDB database file!',
      'IO Error: Failure while replaying WAL file "index.duckdb.wal"',
    ];
    for (const message of rebuildable) {
      expect(isNonCorruptionOpenError(new Error(message)), message).toBe(false);
    }
    expect(isNonCorruptionOpenError(undefined)).toBe(false);
  });
});

describe('index schema', () => {
  // The app discards and rebuilds every user's index when this value changes, even for a comment
  // in the DDL, so a refactoring must keep it. For an intended schema change, or a SCHEMA_VERSION
  // bump, paste the new hash from the failure.
  it('keeps the version and the DDL text byte for byte', () => {
    const text = `v${SCHEMA_VERSION}\n${SCHEMA_DDL.join('\n')}`;
    expect(createHash('sha256').update(text).digest('hex')).toBe('11c9a85c276fd0ffdce9b9d12b4999bd6516359619818bdb8b4d3a86acedc6ff');
  });
});

describe('DUCKDB_EXTENSION_DIR', () => {
  const home = mkdtempSync(join(tmpdir(), 'claudescope-extdir-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('defaults under CLAUDESCOPE_HOME when the override is unset', async () => {
    const saved = { ext: process.env.DUCKDB_EXTENSION_DIR, home: process.env.CLAUDESCOPE_HOME };
    delete process.env.DUCKDB_EXTENSION_DIR;
    process.env.CLAUDESCOPE_HOME = home;
    try {
      vi.resetModules();
      const config = await import('../src/config.js');
      expect(config.DUCKDB_EXTENSION_DIR).toBe(join(home, 'duckdb-extensions'));
    } finally {
      if (saved.ext === undefined) delete process.env.DUCKDB_EXTENSION_DIR;
      else process.env.DUCKDB_EXTENSION_DIR = saved.ext;
      if (saved.home === undefined) delete process.env.CLAUDESCOPE_HOME;
      else process.env.CLAUDESCOPE_HOME = saved.home;
      vi.resetModules();
    }
  });
});
