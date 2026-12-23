import type { ExtensionsResponse, SkillsResponse, SubagentsResponse } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';

export interface ExtensionsData {
  skills: SkillsResponse;
  subagents: SubagentsResponse;
  extensions: ExtensionsResponse;
}

// One failed request fails the page, so a kind that did not load is never shown as empty.
async function loadExtensions(signal: AbortSignal): Promise<ExtensionsData> {
  const [skills, subagents, extensions] = await Promise.all([
    api.skills(signal),
    api.subagents(signal),
    api.extensions(signal),
  ]);
  return { skills, subagents, extensions };
}

export const useExtensions = () => useApi(loadExtensions, []);
