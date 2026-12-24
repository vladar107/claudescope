import { describe, expect, it } from 'vitest';
import type { SubagentRun, ThreadItem } from '@claudescope/shared';
import { resolveHash } from '../src/pages/session/hashAnchor.js';

const turn = (uuid: string, resultUuids?: string[]): ThreadItem => ({
  uuid,
  parentUuid: null,
  role: 'assistant',
  timestamp: '2026-01-01T00:00:00Z',
  isSidechain: false,
  blocks: [],
  ...(resultUuids ? { resultUuids } : {}),
});

const run = (agentId: string, thread: ThreadItem[]): SubagentRun => ({
  agentId,
  agentType: 'Explore',
  description: 'd',
  messageCount: thread.length,
  toolCallCount: 0,
  totalTokens: 0,
  thread,
});

describe('resolveHash', () => {
  const thread = [turn('m1', ['r1', 'm2']), turn('m2')];
  const runs = [run('one', [turn('x1')]), run('two', [turn('y1', ['yr1'])])];
  const resolve = (hash: string) => resolveHash(hash, thread, runs);

  it('sends a merged tool-result uuid to its calling turn, unless the uuid is a turn of its own', () => {
    expect(resolve('r1')).toEqual({ elementId: 'm1' });
    expect(resolve('m2')).toEqual({ elementId: 'm2' });
  });

  it('names the run to open for a uuid inside a subagent', () => {
    expect(resolve('yr1')).toEqual({ elementId: 'y1', runId: 'two' });
    expect(resolve('x1')).toEqual({ elementId: 'x1', runId: 'one' });
  });

  it('still opens a run linked by its own anchor, and has no target without a hash', () => {
    expect(resolve('subagent-one')).toEqual({ elementId: 'subagent-one', runId: 'one' });
    expect(resolve('')).toBeNull();
  });
});
