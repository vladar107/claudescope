import { describe, expect, it } from 'vitest';
import type { SubagentRun, ThreadItem } from '@claudescope/shared';
import { buildChangeset, collectEditCalls, fileStats } from '../src/changeset.js';

function turn(blocks: ThreadItem['blocks']): ThreadItem {
  return { uuid: 'u', parentUuid: null, role: 'assistant', timestamp: 't', isSidechain: false, blocks };
}
const tool = (name: string, input: unknown) => ({ kind: 'tool' as const, id: name, name, input });

describe('buildChangeset', () => {
  it('groups Edit/MultiEdit/Write by file (cheap, no diffing) in first-seen order', () => {
    const thread = [
      turn([tool('Edit', { file_path: 'src/a.ts', old_string: 'one\ntwo', new_string: 'one\nTWO\nthree' })]),
      turn([tool('Write', { file_path: 'src/b.ts', content: 'x\ny' })]),
      turn([
        tool('MultiEdit', {
          file_path: 'src/a.ts',
          edits: [{ old_string: 'k', new_string: 'K' }],
        }),
      ]),
    ];
    const changes = buildChangeset(thread, []);
    expect(changes.map((c) => c.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(changes[0]!.edits).toHaveLength(2);
    expect(changes[0]!.lang).toBe('ts');
  });

  it('computes per-file add/del stats lazily via fileStats', () => {
    const a = fileStats([
      { oldText: 'one\ntwo', newText: 'one\nTWO\nthree' },
      { oldText: 'k', newText: 'K' },
    ]);
    expect(a).toEqual({ additions: 3, deletions: 2 });
    expect(fileStats([{ oldText: '', newText: 'x\ny' }])).toEqual({ additions: 2, deletions: 0 });
  });

  it('includes files changed inside subagents', () => {
    const sub: SubagentRun = {
      agentId: 's1', agentType: 'general-purpose', description: 'd',
      messageCount: 1, toolCallCount: 1, totalTokens: 0,
      thread: [turn([tool('Write', { file_path: 'sub/c.py', content: 'print(1)' })])],
    };
    const changes = buildChangeset([], [sub]);
    expect(changes.map((c) => c.path)).toEqual(['sub/c.py']);
    expect(changes[0]!.lang).toBe('py');
  });

  describe('copied turns of forked runs', () => {
    const edit = (id: string, path: string, to: string, copied?: true): ThreadItem => ({
      ...turn([{ kind: 'tool', id, name: 'Edit', input: { file_path: path, old_string: 'a', new_string: to } }]),
      ...(copied ? { copied } : {}),
    });
    const run = (agentId: string, ...thread: ThreadItem[]): SubagentRun => ({
      agentId, agentType: 'worker', description: 'd', messageCount: 1, toolCallCount: 1, totalTokens: 0, thread,
    });
    const listed = (thread: ThreadItem[], runs: SubagentRun[]) =>
      buildChangeset(thread, runs).map((c) => [c.path, c.edits.map((e) => e.newText)]);

    it('leaves out a copy whose original is there, but not an own edit of the same file', () => {
      const main = [edit('c1', 'a.ts', 'parent')];
      const runs = [run('s1', edit('c1', 'a.ts', 'parent', true), edit('c2', 'a.ts', 'run'))];
      expect(listed(main, runs)).toEqual([['a.ts', ['parent', 'run']]]);
      expect(collectEditCalls(main, runs).map((c) => [c.toolUseId, c.copied])).toEqual([['c1', false], ['c1', true], ['c2', false]]);
    });

    it('leaves out a copy that comes before its original', () => {
      const runs = [run('nested', edit('c1', 'a.ts', 'forked', true)), run('forked', edit('c1', 'a.ts', 'forked'))];
      expect(listed([], runs)).toEqual([['a.ts', ['forked']]]);
    });

    it('lists one of several copies when the original is gone', () => {
      const copy = edit('c1', 'a.ts', 'lost', true);
      expect(listed([], [run('s1', copy), run('s2', copy)])).toEqual([['a.ts', ['lost']]]);
    });

    it('tells copies apart by the call id and the path', () => {
      const copies = [edit('c1', 'a.ts', 'one', true), edit('c1', 'b.ts', 'two', true), edit('c2', 'a.ts', 'three', true)];
      expect(listed([], [run('s1', ...copies), run('s2', ...copies)])).toEqual([['a.ts', ['one', 'three']], ['b.ts', ['two']]]);
    });
  });

  it('ignores non-file tools and returns empty when nothing changed', () => {
    const thread = [turn([tool('Bash', { command: 'ls' }), tool('Read', { file_path: 'x.ts' })])];
    expect(buildChangeset(thread, [])).toEqual([]);
  });
});

describe('collectEditCalls', () => {
  it('keys each edit-bearing call by (uuid, toolUseId) and flags subagent edits', () => {
    const main: ThreadItem[] = [
      {
        uuid: 'u1', parentUuid: null, role: 'assistant', timestamp: '2026-01-01T00:00:00Z',
        isSidechain: false,
        blocks: [
          { kind: 'tool', id: 'call_1', name: 'MultiEdit', input: {
            file_path: 'src/a.ts',
            edits: [
              { old_string: 'a', new_string: 'b' },
              { old_string: 'c', new_string: 'd' },
            ],
          } },
        ],
      },
    ];
    const sub: SubagentRun = {
      agentId: 's1', agentType: 'Explore', description: 'd',
      messageCount: 1, toolCallCount: 1, totalTokens: 0,
      thread: [turn([tool('Write', { file_path: 'sub/c.py', content: 'print(1)' })])],
    };
    const calls = collectEditCalls(main, [sub]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      path: 'src/a.ts', toolName: 'MultiEdit', uuid: 'u1', toolUseId: 'call_1',
      isSidechain: false,
    });
    expect(calls[0]!.edits).toHaveLength(2);
    expect(calls[1]).toMatchObject({ path: 'sub/c.py', toolName: 'Write', isSidechain: true });
  });
});
