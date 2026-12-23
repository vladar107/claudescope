import { beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalRow } from '../src/connectors/canonical.js';
import { connectors } from '../src/connectors/registry.js';
import {
  connectorsWithoutSkillInvocationSignal,
  connectorsWithSkillInvocationSignal,
  hasSkillInvocationSignal,
} from '../src/data/agents/capabilities.js';
import { SIGNAL_FIXTURES, SKILL } from './connector-fixtures/index.js';

const registryIds = connectors.map((c) => c.id);
const withSignal = connectorsWithSkillInvocationSignal();
const withoutSignal = connectorsWithoutSkillInvocationSignal();
const rowsByConnector = new Map<string, CanonicalRow[]>();

beforeAll(async () => {
  for (const [id, fixtures] of Object.entries(SIGNAL_FIXTURES)) {
    rowsByConnector.set(id, await fixtures.skillLoad());
  }
});

describe('skill-invocation signal declaration', () => {
  it('classifies every registered connector exactly once', () => {
    expect([...withSignal, ...withoutSignal].sort()).toEqual([...registryIds].sort());
    expect(withSignal.filter((id) => withoutSignal.includes(id))).toEqual([]);
    for (const id of withSignal) expect(hasSkillInvocationSignal(id)).toBe(true);
    for (const id of withoutSignal) expect(hasSkillInvocationSignal(id)).toBe(false);
  });

  it('declares a signal for Claude Code, whose column is derived in SQL', () => {
    expect(hasSkillInvocationSignal('claude-code')).toBe(true);
  });
});

const withShape = (shape: 'native-call' | 'file-read') =>
  Object.entries(SIGNAL_FIXTURES).filter(([id, f]) => f.skillLoadShape === shape && withSignal.includes(id)).map(([id]) => id);
const NATIVE_CALL = withShape('native-call');
const FILE_READ = withShape('file-read');

describe('connectors that declare a skill-invocation signal', () => {
  it('is every declared TypeScript normalizer, split by how the load is recorded', () => {
    expect([...NATIVE_CALL, ...FILE_READ].sort()).toEqual(
      Object.keys(SIGNAL_FIXTURES).filter((id) => withSignal.includes(id)).sort(),
    );
  });

  it.each(NATIVE_CALL)('records the native call as a canonical Skill block (%s)', (id) => {
    expect(hasSkillInvocationSignal(id)).toBe(true);
    const rows = rowsByConnector.get(id)!;
    expect(rows.length).toBeGreaterThan(0);
    const named = rows.filter((r) => r.skill_names !== '');
    expect(named.length).toBe(1);
    expect(named[0]!.skill_names.split(',')).toContain(SKILL);
    expect(named[0]!.tool_names.split(',')).toContain('Skill');
  });

  it.each(FILE_READ)('names the skill from the SKILL.md read without inventing a call (%s)', (id) => {
    expect(hasSkillInvocationSignal(id)).toBe(true);
    const rows = rowsByConnector.get(id)!;
    expect(rows.length).toBeGreaterThan(0);
    const named = rows.filter((r) => r.skill_names !== '');
    expect(named.length).toBe(1);
    expect(named[0]!.skill_names.split(',')).toContain(SKILL);
    expect(rows.some((r) => r.tool_names.split(',').includes('Skill'))).toBe(false);
  });
});

describe('connectors whose format records no skill invocation', () => {
  it('leave skill_names empty on every row', () => {
    for (const id of withoutSignal) {
      expect(hasSkillInvocationSignal(id)).toBe(false);
      const rows = rowsByConnector.get(id)!;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.skill_names === '')).toBe(true);
      expect(rows.some((r) => r.tool_names.split(',').includes('Skill'))).toBe(false);
    }
  });
});
