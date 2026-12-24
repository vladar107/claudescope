import { createContext } from 'react';
import type { RevealSets } from './search.js';

export interface SessionReveal extends RevealSets {
  hashRunIds: Set<string>;
}

export const SessionSearchContext = createContext<SessionReveal>({
  blockIds: new Set<string>(),
  subagentIds: new Set<string>(),
  hashRunIds: new Set<string>(),
});
