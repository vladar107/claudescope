/**
 * Fitness function for the interrupt signal contract: a connector either
 * records a user interrupt (and the shared count reads it) or is declared
 * without one, so its interrupt count stays `null` rather than a fabricated 0.
 */

import { describe, expect, it } from 'vitest';
import { connectorsWithInterruptSignal, connectorsWithoutInterruptSignal } from '../src/data/agent-capabilities.js';
import { connectors } from '../src/connectors/registry.js';

describe('interrupt signal declaration', () => {
  it('classifies every registered connector exactly once', () => {
    const all = [...connectorsWithInterruptSignal(), ...connectorsWithoutInterruptSignal()];
    expect(all.sort()).toEqual(connectors.map((c) => c.id).sort());
  });
});
