import type {
  AgentSubagents,
  InstalledSubagent,
  ProjectRef,
  ProjectSubagents,
  SkillUsage,
  SubagentsConnectorOverview,
  SubagentsResponse,
  UnlocatedSubagent,
} from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { connectors, detectedConnectors } from '../connectors/registry.js';
import type { AgentConnector, SubagentEntry } from '../connectors/types.js';
import { contractHome } from '../util/paths.js';
import { toolCallRowsSql } from './analytics-metrics.js';
import {
  DEFAULT_CONNECTOR_ID,
  hasSubagentInvocationSignal,
  subagentUsageAvailabilityNote,
} from './agent-capabilities.js';
import { localProjects } from './local-projects.js';
import { getOrSet, loadProjectUsage, mergeUsage, type ProjectUsageIndex } from './project-usage.js';

export interface ConnectorSubagentEntries {
  connectorId: string;
  entries: SubagentEntry[];
}

export interface SubagentsConnectorInfo {
  id: string;
  label: string;
  supported: boolean;
}

export type SubagentUsageIndex = Map<string, Map<string, SkillUsage>>;

export interface ConnectorProjectSubagents {
  connectorId: string;
  project: ProjectRef;
  entries: SubagentEntry[];
}

export interface ProjectSubagentData {
  collected: ConnectorProjectSubagents[];
  usage: ProjectUsageIndex;
  detected: ReadonlySet<string>;
}

function safeSubagents(c: AgentConnector): SubagentEntry[] {
  try {
    return c.subagents?.() ?? [];
  } catch (err) {
    console.warn(`[subagents] ${c.id} subagents failed:`, err);
    return [];
  }
}

export function collectInstalledSubagents(): ConnectorSubagentEntries[] {
  return connectors
    .filter((c) => c.subagents)
    .map((c) => ({ connectorId: c.id, entries: safeSubagents(c) }));
}

// `only` keeps an agent that is not installed from appearing because a repository holds a dir it would read.
function collectProjectSubagents(
  projects: ProjectRef[],
  only: ReadonlySet<string>,
): ConnectorProjectSubagents[] {
  const out: ConnectorProjectSubagents[] = [];
  for (const c of connectors) {
    if (!c.projectSubagents || !only.has(c.id)) continue;
    for (const project of projects) {
      let entries: SubagentEntry[] = [];
      try {
        entries = c.projectSubagents(project.cwd);
      } catch (err) {
        console.warn(`[subagents] ${c.id} project subagents failed:`, err);
      }
      if (entries.length > 0) out.push({ connectorId: c.id, project, entries });
    }
  }
  return out;
}

export async function loadSubagentUsage(sessionWhere: string[] = []): Promise<SubagentUsageIndex> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT COALESCE(s.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)}) AS agent,
            t.subagent,
            count(*) AS calls,
            count(DISTINCT t.session_id) AS sessions,
            strftime(max(t.ts), '%Y-%m-%dT%H:%M:%S.%gZ') AS last_used
     FROM (
       SELECT unnest(string_split(e.subagent_names, ',')) AS subagent, e.session_id, e.ts
       FROM events e
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND e.subagent_names <> ''
     ) t
     JOIN sessions s ON t.session_id = s.id
     WHERE ${["t.subagent <> ''", ...sessionWhere].join(' AND ')}
     GROUP BY 1, 2`,
  );

  const index: SubagentUsageIndex = new Map();
  for (const r of rows) {
    const rd = readRow(r, 'subagents-usage');
    const agent = rd.str('agent');
    const lastUsedAt = rd.str('last_used');
    let byName = index.get(agent);
    if (!byName) {
      byName = new Map();
      index.set(agent, byName);
    }
    byName.set(rd.str('subagent'), {
      calls: rd.num('calls'),
      sessions: rd.num('sessions'),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
  }
  return index;
}

function toInstalled(entry: SubagentEntry, visibleTo: string[], usage?: SkillUsage): InstalledSubagent {
  const sourcePath = contractHome(entry.path);
  const realPath = entry.realPath !== entry.path ? contractHome(entry.realPath) : undefined;
  return {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    origin: entry.origin,
    ...(entry.plugin ? { plugin: entry.plugin } : {}),
    sourcePath,
    ...(realPath ? { realPath } : {}),
    updatedAt: entry.updatedAt,
    visibleTo,
    ...(usage ? { usage } : {}),
  };
}

function agentsByRealPath(
  collected: { connectorId: string; entries: SubagentEntry[] }[],
): Map<string, Set<string>> {
  const byRealPath = new Map<string, Set<string>>();
  for (const { connectorId, entries } of collected) {
    for (const entry of entries) {
      let ids = byRealPath.get(entry.realPath);
      if (!ids) {
        ids = new Set();
        byRealPath.set(entry.realPath, ids);
      }
      ids.add(connectorId);
    }
  }
  return byRealPath;
}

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

function buildAgentSubagents(
  info: SubagentsConnectorInfo,
  entries: SubagentEntry[],
  byRealPath: Map<string, Set<string>>,
  usage: SubagentUsageIndex,
  home: ConnectorSubagentEntries[],
  projectData?: ProjectSubagentData,
): AgentSubagents {
  const usageSignal = hasSubagentInvocationSignal(info.id);
  const note = subagentUsageAvailabilityNote(info.id);
  const byName = usage.get(info.id);

  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    const key = definitionKey(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const homeKeys = usageKeysOf(unique);

  const usageIn = (keys: string[], names: Map<string, SkillUsage> | undefined): SkillUsage | undefined =>
    usageSignal
      ? mergeUsage(keys.map((k) => names?.get(k)).filter((u): u is SkillUsage => u !== undefined))
      : undefined;

  const subagents = unique
    .map((entry) => {
      const visibleTo = [...(byRealPath.get(entry.realPath) ?? [])]
        .filter((id) => id !== info.id)
        .sort();
      return toInstalled(entry, visibleTo, usageIn(homeKeys.get(entry)!, byName));
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const definedNames = new Set([...homeKeys.values()].flat());

  const projectUsage = projectData?.usage.get(info.id);
  const projectNames = new Map<string, Set<string>>();
  const projects: ProjectSubagents[] = (projectData?.collected ?? [])
    .filter((c) => c.connectorId === info.id)
    .map((c) => {
      const inProject = new Set<string>();
      const own = c.entries.filter((entry) => {
        // A project file that links to a home definition is that definition, already listed above.
        const key = definitionKey(entry);
        if (seen.has(key) || inProject.has(key)) return false;
        inProject.add(key);
        return true;
      });
      const keys = usageKeysOf(own, unique.map((e) => e.name));
      projectNames.set(c.project.cwd, new Set([...keys.values()].flat()));
      const names = projectUsage?.get(c.project.cwd);
      const sameProject = agentsByRealPath([
        ...home,
        ...(projectData?.collected ?? []).filter((o) => o.project.cwd === c.project.cwd),
      ]);
      return {
        project: { ...c.project, cwd: contractHome(c.project.cwd) },
        subagents: own
          .map((entry) => {
            const visibleTo = [...(sameProject.get(entry.realPath) ?? [])]
              .filter((id) => id !== info.id && projectData?.detected.has(id))
              .sort();
            return toInstalled(entry, visibleTo, usageIn(keys.get(entry)!, names));
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .filter((p) => p.subagents.length > 0)
    .sort(
      (a, b) =>
        a.project.displayName.localeCompare(b.project.displayName) ||
        a.project.cwd.localeCompare(b.project.cwd),
    );

  // A name is located per project: a definition in one repository does not explain its use in another.
  const unlocatedUsage = new Map<string, SkillUsage[]>();
  const usageByProject: Iterable<[string, Map<string, SkillUsage>]> =
    projectUsage ?? (projectData ? [] : [['', byName ?? new Map<string, SkillUsage>()]]);
  for (const [cwd, names] of usageByProject) {
    const here = projectNames.get(cwd);
    for (const [name, u] of names) {
      if (definedNames.has(name) || here?.has(name)) continue;
      getOrSet(unlocatedUsage, name, () => []).push(u);
    }
  }
  const unlocated: UnlocatedSubagent[] = usageSignal
    ? [...unlocatedUsage]
        .map(([name, hits]) => ({ name, usage: mergeUsage(hits)! }))
        .sort((a, b) => b.usage.calls - a.usage.calls || a.name.localeCompare(b.name))
    : [];

  return {
    connectorId: info.id,
    label: info.label,
    usageSignal,
    ...(note ? { usageNote: note } : {}),
    subagents,
    projects,
    unlocated,
  };
}

function toOverview(info: SubagentsConnectorInfo, agent: AgentSubagents): SubagentsConnectorOverview {
  const all = [...agent.subagents, ...agent.projects.flatMap((p) => p.subagents)];
  const installed = all.length;
  const used = all.filter((s) => (s.usage?.calls ?? 0) > 0).length;

  return {
    connectorId: info.id,
    label: info.label,
    supported: info.supported,
    usageSignal: agent.usageSignal,
    installed,
    used,
    neverUsed: agent.usageSignal ? installed - used : 0,
    unlocated: agent.unlocated.length,
  };
}

export function buildSubagentsResponse(
  connectorInfos: SubagentsConnectorInfo[],
  collected: ConnectorSubagentEntries[],
  usage: SubagentUsageIndex,
  projectData?: ProjectSubagentData,
): SubagentsResponse {
  const byRealPath = agentsByRealPath(collected);
  const entriesById = new Map(collected.map((c) => [c.connectorId, c.entries]));

  const byConnector = new Map<string, AgentSubagents>();
  const overviews: SubagentsConnectorOverview[] = [];
  for (const info of connectorInfos) {
    const agent = buildAgentSubagents(
      info,
      entriesById.get(info.id) ?? [],
      byRealPath,
      usage,
      collected,
      projectData,
    );
    byConnector.set(info.id, agent);
    overviews.push(toOverview(info, agent));
  }

  const rank = (o: SubagentsConnectorOverview) =>
    o.supported && o.installed > 0 ? 0 : o.supported ? 1 : 2;
  overviews.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));

  const agents = overviews
    .filter((o) => o.supported)
    .map((o) => byConnector.get(o.connectorId))
    .filter((a): a is AgentSubagents => a !== undefined);

  return { connectors: overviews, agents };
}

export async function collectSubagents(): Promise<SubagentsResponse> {
  const collected = collectInstalledSubagents();
  const usage = await loadSubagentUsage();
  const infos = detectedConnectors(
    collected
      .filter((c) => c.entries.some((e) => e.origin !== 'shared'))
      .map((c) => c.connectorId),
  ).map((c): SubagentsConnectorInfo => ({ id: c.id, label: c.label, supported: Boolean(c.subagents) }));
  const detected = new Set(infos.map((i) => i.id));
  const projectData: ProjectSubagentData = {
    collected: collectProjectSubagents(await localProjects(), detected),
    usage: await loadProjectUsage('subagent_names'),
    detected,
  };
  return buildSubagentsResponse(infos, collected, usage, projectData);
}
