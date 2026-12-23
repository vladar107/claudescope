import type { AgentSubagents, SubagentsResponse } from '@claudescope/shared';
import type { SubagentEntry } from '../connectors/types.js';
import { hasSubagentInvocationSignal, subagentUsageAvailabilityNote } from './agent-capabilities.js';
import {
  buildInventory,
  collectInstalled,
  collectInventory,
  loadUsage,
  type AgentInventory,
  type ConnectorEntries,
  type ConnectorInfo,
  type ConnectorProjectEntries,
  type DefinitionKind,
  type ProjectData,
  type UsageIndex,
} from './extension-inventory.js';

export type ConnectorSubagentEntries = ConnectorEntries<SubagentEntry>;
export type SubagentsConnectorInfo = ConnectorInfo;
export type SubagentUsageIndex = UsageIndex;
export type ConnectorProjectSubagents = ConnectorProjectEntries<SubagentEntry>;
export type ProjectSubagentData = ProjectData<SubagentEntry>;

// One config file can define several agents, so the file alone does not identify one.
const definitionKey = (e: SubagentEntry): string => `${e.realPath}\0${e.name}`;

// An alias that is another definition's name, or that two definitions share, belongs to neither.
function usageKeysOf(entries: SubagentEntry[], alsoReserved: Iterable<string> = []): Map<SubagentEntry, string[]> {
  const reserved = new Set([...entries.map((e) => e.name), ...alsoReserved]);
  const aliasSeen = new Set<string>();
  for (const e of entries) {
    for (const alias of new Set(e.aliases)) {
      if (aliasSeen.has(alias)) reserved.add(alias);
      aliasSeen.add(alias);
    }
  }
  return new Map(
    entries.map((e) => [e, [...new Set([e.name, ...e.aliases.filter((a) => !reserved.has(a))])]]),
  );
}

const SUBAGENTS: DefinitionKind<SubagentEntry> = {
  noun: 'subagents',
  usageColumn: 'subagent_names',
  home: (c) => c.subagents && (() => c.subagents!()),
  project: (c) => c.projectSubagents && ((dir) => c.projectSubagents!(dir)),
  identity: definitionKey,
  usageKeys: usageKeysOf,
  projectNames: (_all, ownKeys) => [...ownKeys.values()].flat(),
  hasUsageSignal: hasSubagentInvocationSignal,
  usageNote: subagentUsageAvailabilityNote,
};

export function collectInstalledSubagents(): ConnectorSubagentEntries[] {
  return collectInstalled(SUBAGENTS);
}

export function loadSubagentUsage(sessionWhere: string[] = []): Promise<SubagentUsageIndex> {
  return loadUsage('subagent_names', sessionWhere);
}

function toAgentSubagents({ items, projects, unlocated, ...agent }: AgentInventory<SubagentEntry>): AgentSubagents {
  return {
    ...agent,
    subagents: items,
    projects: projects.map((p) => ({ project: p.project, subagents: p.items })),
    unlocated,
  };
}

export function buildSubagentsResponse(
  connectorInfos: SubagentsConnectorInfo[],
  collected: ConnectorSubagentEntries[],
  usage: SubagentUsageIndex,
  projectData?: ProjectSubagentData,
): SubagentsResponse {
  const inventory = buildInventory(SUBAGENTS, connectorInfos, collected, usage, projectData);
  return {
    connectors: inventory.map((i) => i.overview),
    agents: inventory.filter((i) => i.overview.supported).map((i) => toAgentSubagents(i.agent)),
  };
}

export async function collectSubagents(): Promise<SubagentsResponse> {
  const collected = collectInstalledSubagents();
  const usage = await loadSubagentUsage();
  const { infos, projectData } = await collectInventory(SUBAGENTS, collected);
  return buildSubagentsResponse(infos, collected, usage, projectData);
}
