import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    extensionAlias: { '.js': ['.ts', '.js'] },
    alias: {
      '@claudescope/shared': resolve(root, 'packages/shared/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts'],
    setupFiles: ['packages/server/test/sandbox-env.ts'],
    env: {
      // A shared cache avoids downloading extensions for each temporary test home.
      DUCKDB_EXTENSION_DIR: join(homedir(), '.duckdb', 'extensions'),
      FTS_REBUILD_MIN_INTERVAL_MS: '0',
    },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Concurrent DuckDB installs contend for the same file lock on Windows.
    fileParallelism: process.platform !== 'win32',
  },
});
