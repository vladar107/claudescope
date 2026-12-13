import { createContext } from 'react';
import type { RevealSets } from './search.js';

export const SessionSearchContext = createContext<RevealSets>({
  blockIds: new Set<string>(),
  subagentIds: new Set<string>(),
});
