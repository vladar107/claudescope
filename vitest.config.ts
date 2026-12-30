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
    globalSetup: ['packages/server/test/install-duckdb-extensions.ts'],
    setupFiles: ['packages/server/test/sandbox-env.ts'],
    env: {
      // A shared cache avoids downloading extensions for each temporary test home.
      DUCKDB_EXTENSION_DIR: join(homedir(), '.duckdb', 'extensions'),
    },
    testTimeout: 30_000,
    // Many hooks build an index, which takes long on a loaded machine or a Windows runner.
    hookTimeout: 120_000,
  },
});
