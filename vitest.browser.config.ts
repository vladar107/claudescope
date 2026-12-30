import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

const config = mergeConfig(
  base,
  defineConfig({
    test: {
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  }),
);
// mergeConfig would add to the list of the base config.
config.test!.include = ['packages/web/test/browser/**/*.browser.ts'];

export default config;
