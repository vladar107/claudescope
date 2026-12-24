import { describe, expect, it } from 'vitest';
import type { InstalledMcpServer, PricingConfig } from '@claudescope/shared';
import { errorLine, errorSignature } from '../src/data/insights/error-signature.js';
import { callsPerServer } from '../src/data/insights/unused-mcp.js';
import { modelFitFindings } from '../src/data/insights/model-fit.js';
import type { InsightContext } from '../src/data/insights/context.js';

describe('error signatures', () => {
  it('picks the last error line of a log, not its header', () => {
    const body = ['Traceback (most recent call last):', '  File "/a/b.py", line 3, in <module>', "KeyError: 'name'"].join('\n');
    expect(errorLine(body)).toBe("KeyError: 'name'");
    expect(errorLine('\u001b[31merror\u001b[0m: build failed\nsee log')).toBe('error: build failed');
    expect(errorLine('   \n\n')).toBeNull();
  });

  it('finds no error line in plain output, a bare exit code or a contentless header', () => {
    const bodies = [
      'Exit code 1\n./src/History.sln\n./src/History.csproj',
      '000',
      'Exit code 1',
      'Traceback (most recent call last):',
      'FAIL',
      'Exit code 1\n\u001b[31mFAIL\u001b[0m',
    ];
    expect(bodies.map(errorLine)).toEqual(bodies.map(() => null));
  });

  it.each([
    'File does not exist.',
    '(eval):1: no matches found: --include=*.go',
    'connect ECONNREFUSED 127.0.0.1:80',
    "Couldn't determine which page this action targets",
  ])('counts "%s" as an error line, whatever follows it', (line) => {
    expect(errorLine(`Exit code 1\n${line}\n000`)).toBe(line);
  });

  it('folds paths, ids, hashes and numbers but keeps different failures apart', () => {
    const a = errorSignature('ENOENT: no such file /Users/x/repo/a.ts at line 12');
    const b = errorSignature('ENOENT: no such file /tmp/other/b.ts at line 991');
    expect(a).toBe(b);
    expect(errorSignature('session 3f2a1b4c-1111-2222-3333-444455556666 not found commit deadbeef1')).toBe(
      errorSignature('session 9a9a9a9a-aaaa-bbbb-cccc-ddddeeeeffff not found commit 0123abc9f'),
    );
    expect(errorSignature('EACCES: permission denied /a/b')).not.toBe(errorSignature('ENOENT: no such file /a/b'));
  });
});

describe('MCP call attribution', () => {
  const server = (name: string): InstalledMcpServer => ({ name, transport: 'stdio', scope: 'user', sourcePath: '~/x.json' });

  it('credits the longest matching prefix and leaves other tools uncounted', () => {
    const foo = server('foo');
    const fooBar = server('foo_bar');
    const idle = server('idle');
    const calls = new Map([
      ['foo_bar_search', 3],
      ['foo_list', 2],
      ['bash', 9],
    ]);
    const out = callsPerServer([foo, fooBar, idle], (s) => `${s.name}_`, calls);
    expect(out.get(fooBar)).toBe(3);
    expect(out.get(foo)).toBe(2);
    expect(out.get(idle)).toBe(0);
  });

  it('credits every server sharing the matching prefix, so none reads as unused', () => {
    const user = server('github');
    const bundled = { ...server('github'), plugin: { name: 'gh' } };
    const out = callsPerServer([user, bundled], (s) => `mcp__${s.name}__`, new Map([['mcp__github__fetch_pr', 1]]));
    expect([out.get(user), out.get(bundled)]).toEqual([1, 1]);
  });
});

describe('model-fit', () => {
  const pricing: PricingConfig = {
    models: {
      big: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
      small: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
      rare: { input: 0.1, output: 0.5, cacheWrite: 0.1, cacheRead: 0.01 },
      local: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    },
    default: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  };
  const ctx = { pricing, weeks: [], config: [], connector: { id: 'x' } } as unknown as InsightContext;
  const row = (sessionId: string, model: string, edited: boolean, costUsd: number) => ({
    sessionId,
    title: null,
    startedAt: null,
    week: null,
    model,
    edited,
    costUsd,
    input: 100_000,
    output: 100_000,
    cacheRead: 0,
    cacheWrite: 0,
  });

  it('offers the cheapest model used in enough sessions, never a zero-rated or rarely used one', () => {
    const usage = [
      row('s1', 'big', false, 9),
      row('s2', 'big', false, 9),
      row('s3', 'big', false, 9),
      row('s4', 'big', true, 50),
      row('s5', 'small', true, 1),
      row('s6', 'small', true, 1),
      row('s7', 'small', false, 1),
      row('s8', 'rare', false, 1),
      row('s9', 'local', false, 0),
      row('s10', 'local', false, 0),
      row('s11', 'local', false, 0),
    ];
    const [finding] = modelFitFindings(ctx, usage);
    expect(finding?.title).toContain('on big in 3 sessions');
    expect(finding?.suggestion).toContain('small');
    expect(finding?.suggestion).not.toContain('rare');
    expect(finding?.estimatedSavings?.costUsd).toBeCloseTo(27 - 1.8, 2);
  });

  it('reports nothing under the spend floor', () => {
    expect(modelFitFindings(ctx, [row('s1', 'big', false, 1), row('s2', 'big', false, 1), row('s3', 'big', false, 1)])).toEqual([]);
  });
});
