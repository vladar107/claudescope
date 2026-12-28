import type { AgentSkills, ProjectRef, SkillsConnectorOverview, SkillsResponse } from '@claudescope/shared';
import { sqlString } from '../../db/duckdb.js';
import type { SkillEntry } from '../../connectors/types.js';
import { hasSkillInvocationSignal, skillUsageAvailabilityNote } from '../agents/capabilities.js';
import {
  allItems,
  buildInventory,
  collectInProjects,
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
} from './inventory.js';

export type ConnectorSkillEntries = ConnectorEntries<SkillEntry>;
export type SkillsConnectorInfo = ConnectorInfo;
export type SkillUsageIndex = UsageIndex;
export type ConnectorProjectSkills = ConnectorProjectEntries<SkillEntry>;
export type ProjectSkillData = ProjectData<SkillEntry>;

const entryKeys = (entry: SkillEntry): string[] => {
  // A recorded use under this name is another skill's.
  if (entry.usageUnknown) return [];
  return entry.dirName === entry.name ? [entry.name] : [entry.name, entry.dirName];
};

const ownNames = (entries: SkillEntry[]): Set<string> =>
  new Set(entries.filter((e) => !e.usageUnknown).map((e) => e.name));

// A directory name that is another skill's own name stays that skill's.
function usageKeysOf(entries: SkillEntry[], home: SkillEntry[] = []): Map<SkillEntry, string[]> {
  const own = ownNames([...entries, ...home]);
  return new Map(entries.map((e) => [e, entryKeys(e).filter((key) => key === e.name || !own.has(key))]));
}

const SKILLS: DefinitionKind<SkillEntry> = {
  noun: 'skills',
  usageColumn: 'skill_names',
  home: (c) => c.skills && (() => c.skills!()),
  project: (c) => c.projectSkills && ((dir) => c.projectSkills!(dir)),
  identity: (e) => e.realPath,
  usageKeys: usageKeysOf,
  projectNames: (all) => all.flatMap(entryKeys),
  hasUsageSignal: hasSkillInvocationSignal,
  usageNote: skillUsageAvailabilityNote,
};

export type SkillNameAliases = Map<string, Map<string, string>>;

export function skillNameAliases(collected: ConnectorSkillEntries[]): SkillNameAliases {
  const out: SkillNameAliases = new Map();
  for (const { connectorId, entries } of collected) {
    const byDir = new Map<string, Set<string>>();
    for (const e of entries) {
      if (e.name === e.dirName || e.usageUnknown) continue;
      (byDir.get(e.dirName) ?? byDir.set(e.dirName, new Set()).get(e.dirName)!).add(e.name);
    }
    const aliases = new Map<string, string>();
    const own = ownNames(entries);
    for (const [dir, names] of byDir) if (names.size === 1 && !own.has(dir)) aliases.set(dir, [...names][0]!);
    if (aliases.size > 0) out.set(connectorId, aliases);
  }
  return out;
}

export function skillNameFoldSql(agentExpr: string, skillExpr: string, aliases: SkillNameAliases): string {
  const arms: string[] = [];
  for (const [agent, byDir] of aliases) {
    for (const [dir, name] of byDir) {
      arms.push(`WHEN ${agentExpr} = ${sqlString(agent)} AND ${skillExpr} = ${sqlString(dir)} THEN ${sqlString(name)}`);
    }
  }
  return arms.length === 0 ? skillExpr : `CASE ${arms.join(' ')} ELSE ${skillExpr} END`;
}

export function collectInstalledSkills(): ConnectorSkillEntries[] {
  return collectInstalled(SKILLS);
}

export function collectProjectSkills(
  projects: ProjectRef[],
  only?: ReadonlySet<string>,
): ConnectorProjectSkills[] {
  return collectInProjects(SKILLS, projects, only);
}

export function loadSkillUsage(
  aliases: SkillNameAliases = new Map(),
  sessionWhere: string[] = [],
): Promise<SkillUsageIndex> {
  return loadUsage('skill_names', sessionWhere, (agent, name) => skillNameFoldSql(agent, name, aliases));
}

function latestSkill(agent: AgentInventory<SkillEntry>): Pick<SkillsConnectorOverview, 'preview'> {
  const [latest] = allItems(agent).sort(
    (a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  if (!latest) return {};
  return { preview: { name: latest.name, ...(latest.description ? { description: latest.description } : {}) } };
}

function toAgentSkills({ items, projects, unlocated, ...agent }: AgentInventory<SkillEntry>): AgentSkills {
  return {
    ...agent,
    skills: items,
    projects: projects.map((p) => ({ project: p.project, skills: p.items })),
    unlocated,
  };
}

export function buildSkillsResponse(
  connectorInfos: SkillsConnectorInfo[],
  collected: ConnectorSkillEntries[],
  usage: SkillUsageIndex,
  projectData?: ProjectSkillData,
): SkillsResponse {
  const inventory = buildInventory(SKILLS, connectorInfos, collected, usage, projectData);
  return {
    connectors: inventory.map(({ overview, agent }) => ({ ...overview, ...latestSkill(agent) })),
    agents: inventory.filter((i) => i.overview.supported).map((i) => toAgentSkills(i.agent)),
    securityChecks: false,
  };
}

export async function collectSkills(): Promise<SkillsResponse> {
  const collected = collectInstalledSkills();
  const usage = await loadSkillUsage(skillNameAliases(collected));
  const { infos, projectData } = await collectInventory(SKILLS, collected);
  return buildSkillsResponse(infos, collected, usage, projectData);
}
