import { describe, expect, it } from 'vitest';
import type { SessionMeta, SessionPageResponse, SubagentSummary, ThreadItem } from '@claudescope/shared';
import { mergeUpdate } from '../src/pages/session/sessionUpdate.js';

const turn = (uuid: string, text = uuid): ThreadItem => ({
  uuid,
  parentUuid: null,
  role: 'assistant',
  timestamp: '2026-01-01T00:00:00Z',
  isSidechain: false,
  blocks: [{ kind: 'text', type: 'text', text }],
});

const run = (agentId: string, version = '1'): SubagentSummary => ({
  agentId,
  agentType: 'Explore',
  description: 'd',
  messageCount: 1,
  toolCallCount: 0,
  totalTokens: 0,
  editedFiles: ['/tmp/a.ts'],
  version,
});

const answer = (thread: ThreadItem[], rest: Partial<SessionPageResponse> = {}): SessionPageResponse => ({
  meta: { id: 's', title: 'old' } as SessionMeta,
  thread,
  subagents: [],
  settled: '2:old',
  ...rest,
});

const meta = { id: 's', title: 'new' } as SessionMeta;

describe('mergeUpdate', () => {
  it('puts the turns of the update after the settled ones, which stay the same objects', () => {
    const prev = answer(['a', 'b', 'c', 'd'].map((id) => turn(id)));
    const thread = [turn('c', 'c with a late result'), turn('e'), turn('f')];
    const merged = mergeUpdate(prev, answer(thread, { meta, settled: '3:new', window: { offset: 2, limit: 3, total: 5 } }));
    expect(merged).toEqual(answer([...prev.thread.slice(0, 2), ...thread], { meta, settled: '3:new' }));
    expect(merged).not.toHaveProperty('window');
    expect(merged.thread[0]).toBe(prev.thread[0]);
    expect(merged.thread[1]).toBe(prev.thread[1]);
    expect(prev.thread.map((t) => t.uuid)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops the last turns when an update has none after the settled ones', () => {
    const prev = answer(['a', 'b', 'c'].map((id) => turn(id)));
    const merged = mergeUpdate(prev, answer([], { window: { offset: 2, limit: 0, total: 2 } }));
    expect(merged.thread.map((t) => t.uuid)).toEqual(['a', 'b']);
  });

  it('takes the whole thread of an update without a window', () => {
    const prev = answer(['a', 'b', 'c'].map((id) => turn(id)));
    expect(mergeUpdate(prev, answer([turn('a', 'rewritten'), turn('x')])).thread).toEqual([turn('a', 'rewritten'), turn('x')]);
  });

  it('keeps the subagents array when no run changed', () => {
    const prev = answer([], { subagents: [run('one'), run('two')] });
    expect(mergeUpdate(prev, answer([], { subagents: [run('one'), run('two')] })).subagents).toBe(prev.subagents);
  });

  it.each([
    ['changed', [run('one'), run('two', '2')]],
    ['was linked to its call', [run('one'), { ...run('two'), toolUseId: 't' }]],
    ['was added', [run('zero'), run('one'), run('two')]],
    ['is gone', [run('one')]],
    ['changed its place', [run('two'), run('one')]],
  ])('takes the new runs, and keeps the unchanged ones, when one %s', (_name, subagents) => {
    const prev = answer([], { subagents: [run('one'), run('two')] });
    const merged = mergeUpdate(prev, answer([], { subagents })).subagents;
    expect(merged).toEqual(subagents);
    expect(merged.find((r) => r.agentId === 'one')).toBe(prev.subagents[0]);
  });
});
