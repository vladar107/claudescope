import { describe, expect, it, vi } from 'vitest';
import { copyFileSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import { reload, type Row } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';
import {
  app, work, world, file, cacheDir, cached, write, put, grow, reply, prompt, title, pr, boot, start, restart, contentsOf, freshBuild, pass,
  useAddedLinesWorlds,
} from './read-added-lines-fixture.js';

useAddedLinesWorlds();

describe('a load that stops halfway', () => {
  const saved = (): string => join(work, 'saved.duckdb');
  const run = DuckDBConnection.prototype.run;
  /** Lets `from` statements of the next pass through, and then the given number fail. Returns all it saw. */
  const failFrom = (from: number, count: number): string[] => {
    const seen: string[] = [];
    vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
      const at = seen.push(String(sql).trim()) - 1;
      if (at >= from && at < from + count) return Promise.reject(new Error('stopped'));
      return run.call(this, sql, ...rest);
    });
    return seen;
  };

  const leak = prompt('a', 'a-leak', `use ${githubToken()}`);
  const LOADS: [string, object[], (string | string[])[]][] = [
    ['added lines', [leak, reply('a', 'a-4', { edit: '/tmp/proj/a.ts' })], [['a-leak', 'a-4']]],
    ['the whole file', [title('New title'), pr(8), leak, reply('a', 'a-4', { edit: '/tmp/proj/a.ts' })], [['ai-title', 'pr-link', 'a-leak', 'a-4'], 'a']],
  ];

  /** Indexes a transcript and adds lines to it. `again` returns to that state, and `stops` are the statements to stop its load at. */
  async function grownTranscript(added: object[], expected: (string | string[])[]) {
    put(file('a'), [title('A title'), prompt('a', 'a-1', `the key is ${anthropicKey()}`), reply('a', 'a-2'), pr(7)]);
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass(['a-3']);
    await app.close();
    copyFileSync(process.env.DUCKDB_PATH!, saved());
    const [old, { mtime }] = [readFileSync(file('a')), statSync(file('a'))];
    const restoreOld = (): void => {
      writeFileSync(file('a'), old);
      utimesSync(file('a'), mtime, mtime);
    };
    grow(file('a'), ...added);
    const grown = readFileSync(file('a'));
    const again = async (): Promise<void> => {
      await app.close();
      copyFileSync(saved(), process.env.DUCKDB_PATH!);
      write(file('a'), grown);
      await boot();
      world.reads = [];
    };

    await again();
    const statements = failFrom(0, 0);
    await app.reindex();
    vi.mocked(DuckDBConnection.prototype.run).mockRestore();
    expect(world.reads).toEqual(expected);
    const loading = statements.findIndex((s) => s.includes('FROM read_positions'));
    const loaded = statements.findIndex((s) => s.startsWith('INSERT OR REPLACE INTO read_positions'));
    // What only reads or stages leaves the index as it was. The statement after the last one is the first of the finalize.
    const writes = [...statements.keys()].filter(
      (n) => n > loading && n <= loaded && /^(INSERT|UPDATE|DELETE FROM (?!stage\.))/.test(statements[n]!),
    );
    expect(writes.at(-1)).toBe(loaded);
    return { again, restoreOld, statements, stops: [...writes, loaded + 1] };
  }

  it.each(LOADS)('at any write leaves no event missing or doubled, when it reads %s', async (_, added, expected) => {
    const { again, statements, stops } = await grownTranscript(added, expected);

    // Without the time of each file, which differs between the rounds.
    const withoutFiles = ({ files: _, secret_scans: scans, ...tables }: Record<string, Row[]>): Record<string, Row[]> => ({
      ...tables, secret_scans: scans!.map(({ mtime_ms: _, ...scan }) => scan),
    });
    const beforeLast = withoutFiles(await freshBuild());
    const last = reply('a', 'a-5');
    grow(file('a'), last);
    const complete = withoutFiles(await freshBuild());
    for (const at of stops) {
      for (const [how, count] of [['crash', Infinity], ['failure', 1]] as const) {
        await again();
        failFrom(at, count);
        await app.reindex().catch(() => {});
        vi.mocked(DuckDBConnection.prototype.run).mockRestore();
        expect(cached()).toEqual([]);
        if (how === 'crash') await restart();
        else {
          app.expireFailedLoadBackoffForTests();
          await app.reindex();
          expect(withoutFiles(await contentsOf(app)), `${how} at ${statements[at]}`).toEqual(beforeLast);
        }
        grow(file('a'), last);
        await app.reindex();
        await reload(app);
        expect(withoutFiles(await contentsOf(app)), `${how} at ${statements[at]}, then grown`).toEqual(complete);
      }
    }
  });

  it.each(LOADS)('at any write leaves nothing of the longer version once the old one is back with its old time, when it reads %s', async (_, added, expected) => {
    const { again, restoreOld, statements, stops } = await grownTranscript(added, expected);
    restoreOld();
    const old = await freshBuild();
    for (const at of stops) {
      for (const [how, count] of [['crash', Infinity], ['failure', 1]] as const) {
        await again();
        failFrom(at, count);
        await app.reindex().catch(() => {});
        vi.mocked(DuckDBConnection.prototype.run).mockRestore();
        expect(world.reads).toEqual(expected);
        restoreOld();
        if (how === 'crash') await restart();
        await app.reindex();
        expect(await contentsOf(app), `${how} at ${statements[at]}`).toEqual(old);
      }
    }
  });

  it('leaves added lines on disk after a crash only until the next pass', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    let name = '';
    world.whileReading = () => { name = cached()[0]!; };
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    writeFileSync(join(cacheDir(), name), jsonl([reply('a', 'a-2')]));
    await restart();
    await pass();
  });
});
