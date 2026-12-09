/**
 * Fitness function for the skill-invocation signal contract.
 *
 * `events.skill_names` only carries a name when the source format records a
 * skill load — as a canonical `Skill` tool call, or as a read of the skill's
 * `…/skills/<dir>/SKILL.md`. Where it does neither, the Skills page must report
 * a skill's usage as ABSENT rather than the 0 an empty column would otherwise
 * produce. Two ways to break that are invisible in a
 * connector's own test: a connector DECLARED to have the signal whose
 * normalizer never names a skill (every skill reads "never used" forever),
 * and a connector NOT declared whose normalizer quietly maps some tool to
 * `Skill` (usage fabricated for an agent that cannot report it).
 *
 * So this test walks the real registry: every connector id must be declared
 * either with or without the signal, and each TypeScript normalizer is run over
 * a minimal fixture holding ONE skill load in that agent's own shape — a native
 * call or a read of `…/skills/<name>/SKILL.md`, as the fixture's
 * `skillLoadShape` says. The declared ones must name the skill; a native
 * call must also surface as a canonical `Skill` block, while a file read must
 * NOT (that would invent a call the agent never made). Any undeclared connector
 * must leave `skill_names` empty on every row. Claude Code derives the column
 * in SQL (`skills.integration.test.ts` covers it end to end), so only its
 * declaration is checked here.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalRow } from '../src/connectors/canonical.js';
import { connectors } from '../src/connectors/registry.js';
import {
  connectorsWithoutSkillInvocationSignal,
  connectorsWithSkillInvocationSignal,
  hasSkillInvocationSignal,
} from '../src/data/agent-capabilities.js';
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
    // The only connector with no TypeScript normalizer — its projection is
    // covered end to end by skills.integration.test.ts.
    expect(hasSkillInvocationSignal('claude-code')).toBe(true);
  });
});

const withShape = (shape: 'native-call' | 'file-read') =>
  Object.entries(SIGNAL_FIXTURES).filter(([id, f]) => f.skillLoadShape === shape && withSignal.includes(id)).map(([id]) => id);
/** Agents that record the load as a call of their own. */
const NATIVE_CALL = withShape('native-call');
/** Agents that load a skill by reading its SKILL.md. */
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
    // The read stays the read — a `Skill` block here would be a fabricated call.
    expect(rows.some((r) => r.tool_names.split(',').includes('Skill'))).toBe(false);
  });
});

describe('connectors whose format records no skill invocation', () => {
  it('leave skill_names empty on every row', () => {
    // Empty today; the guard stays so a future connector classified here is
    // checked the moment it lands, never a fabricated name.
    for (const id of withoutSignal) {
      expect(hasSkillInvocationSignal(id)).toBe(false);
      const rows = rowsByConnector.get(id)!;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.skill_names === '')).toBe(true);
      expect(rows.some((r) => r.tool_names.split(',').includes('Skill'))).toBe(false);
    }
  });
});
