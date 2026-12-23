import { describe, expect, it } from 'vitest';
import { connectorsWithInterruptSignal, connectorsWithoutInterruptSignal } from '../src/data/agents/capabilities.js';
import { connectors } from '../src/connectors/registry.js';

describe('interrupt signal declaration', () => {
  it('classifies every registered connector exactly once', () => {
    const all = [...connectorsWithInterruptSignal(), ...connectorsWithoutInterruptSignal()];
    expect(all.sort()).toEqual(connectors.map((c) => c.id).sort());
  });
});
