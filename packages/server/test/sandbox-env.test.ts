/**
 * Rules for the shared test sandbox (`sandbox-env.ts`): it covers every agent
 * source the app can read, and test files don't repeat it.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTING_DEFS } from '../src/settings.js';
import { DERIVED_SOURCE_ENV, SANDBOXED_SOURCE_ENV } from './sandbox-env.js';

const testDir = dirname(fileURLToPath(import.meta.url));

/** Assignments to a source env var whose value, or the const it names, is an `…empty…` path. */
function placeholderSources(source: string): string[] {
  const consts = new Map([...source.matchAll(/const (\w+) = ([^\n]+);/g)].map((m) => [m[1]!, m[2]!]));
  const found: string[] = [];
  for (const m of source.matchAll(/process\.env(?:\.(\w+)|\[['"]?(\w+)['"]?\]) = ([^\n;]+)/g)) {
    const name = m[1] ?? m[2]!;
    const value = consts.get(m[3]!.trim()) ?? m[3]!;
    // A lower-case name is a loop variable: `process.env[v] = …` over a list of sources.
    const isSource = name in SANDBOXED_SOURCE_ENV || /^[a-z]/.test(name);
    if (isSource && /empty/.test(value)) found.push(name);
  }
  return found;
}

describe('test sandbox', () => {
  it('covers every source setting', () => {
    const sources = SETTING_DEFS.filter((d) => d.group === 'sources' && d.envVar).map((d) => d.envVar!);
    expect([...Object.keys(SANDBOXED_SOURCE_ENV), ...DERIVED_SOURCE_ENV].sort()).toEqual(sources.sort());
  });

  it('is not repeated: no test file points a source at an empty placeholder dir', () => {
    const offenders = readdirSync(testDir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && f !== 'sandbox-env.test.ts')
      .flatMap((f) => placeholderSources(readFileSync(join(testDir, f), 'utf8')).map((name) => `${f}: ${name}`));
    expect(offenders).toEqual([]);
  });
});
