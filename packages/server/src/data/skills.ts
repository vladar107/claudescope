import type {
  AgentSkills,
  InstalledSkill,
  ProjectRef,
  ProjectSkills,
  SkillUsage,
  SkillsConnectorOverview,
  SkillsResponse,
  UnlocatedSkill,
} from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { connectors, detectedConnectors } from '../connectors/registry.js';
import { localProjects } from './local-projects.js';
import type { AgentConnector, SkillEntry } from '../connectors/types.js';
import { contractHome } from '../util/paths.js';
import { toolCallRowsSql } from './analytics-metrics.js';
import {
  DEFAULT_CONNECTOR_ID,
  hasSkillInvocationSignal,
  skillUsageAvailabilityNote,
} from './agent-capabilities.js';

export interface ConnectorSkillEntries {
  connectorId: string;
  entries: SkillEntry[];
}

export interface SkillsConnectorInfo {
  id: string;
  label: string;
  supported: boolean;
}

export type SkillUsageIndex = Map<string, Map<string, SkillUsage>>;

export interface ConnectorProjectSkills {
  connectorId: string;
  project: ProjectRef;
  entries: SkillEntry[];
}

// agent -> project cwd ('' when a session has none) -> skill name -> usage
export type ProjectSkillUsageIndex = Map<string, Map<string, Map<string, SkillUsage>>>;

export interface ProjectSkillData {
  collected: ConnectorProjectSkills[];
  usage: ProjectSkillUsageIndex;
  detected: ReadonlySet<string>;
}

export type SkillNameAliases = Map<string, Map<string, string>>;

export function skillNameAliases(collected: ConnectorSkillEntries[]): SkillNameAliases {
  const out: SkillNameAliases = new Map();
  for (const { connectorId, entries } of collected) {
    const byDir = new Map<string, Set<string>>();
    for (const e of entries) {
      if (e.name === e.dirName) continue;
      (byDir.get(e.dirName) ?? byDir.set(e.dirName, new Set()).get(e.dirName)!).add(e.name);
    }
    const aliases = new Map<string, string>();
    for (const [dir, names] of byDir) if (names.size === 1) aliases.set(dir, [...names][0]!);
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

function safeSkills(c: AgentConnector): SkillEntry[] {
  try {
    return c.skills?.() ?? [];
  } catch (err) {
    console.warn(`[skills] ${c.id} skills failed:`, err);
    return [];
  }
}

export function collectInstalledSkills(): ConnectorSkillEntries[] {
  return connectors
    .filter((c) => c.skills)
    .map((c) => ({ connectorId: c.id, entries: safeSkills(c) }));
}

// `only` keeps an agent that is not installed from appearing because a repository holds a dir it would read.
export function collectProjectSkills(
  projects: ProjectRef[],
  only?: ReadonlySet<string>,
): ConnectorProjectSkills[] {
  const out: ConnectorProjectSkills[] = [];
  for (const c of connectors) {
    if (!c.projectSkills || (only && !only.has(c.id))) continue;
    for (const project of projects) {
      let entries: SkillEntry[] = [];
      try {
        entries = c.projectSkills(project.cwd);
      } catch (err) {
        console.warn(`[skills] ${c.id} project skills failed:`, err);
      }
      if (entries.length > 0) out.push({ connectorId: c.id, project, entries });
    }
  }
  return out;
}

function getOrSet<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

export async function loadProjectSkillUsage(): Promise<ProjectSkillUsageIndex> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT COALESCE(s.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)}) AS agent,
            COALESCE(s.project_cwd, '') AS project,
            t.skill AS skill,
            count(*) AS calls,
            count(DISTINCT t.session_id) AS sessions,
            strftime(max(t.ts), '%Y-%m-%dT%H:%M:%S.%gZ') AS last_used
     FROM (
       SELECT unnest(string_split(e.skill_names, ',')) AS skill, e.session_id, e.ts
       FROM events e
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND e.skill_names <> ''
     ) t
     JOIN sessions s ON t.session_id = s.id
     WHERE t.skill <> ''
     GROUP BY 1, 2, 3`,
  );
  const index: ProjectSkillUsageIndex = new Map();
  for (const r of rows) {
    const rd = readRow(r, 'skills-project-usage');
    const lastUsedAt = rd.str('last_used');
    const byProject = getOrSet(index, rd.str('agent'), () => new Map<string, Map<string, SkillUsage>>());
    const byName = getOrSet(byProject, rd.str('project'), () => new Map<string, SkillUsage>());
    byName.set(rd.str('skill'), {
      calls: rd.num('calls'),
      sessions: rd.num('sessions'),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
  }
  return index;
}

function mergeUsage(hits: SkillUsage[]): SkillUsage | undefined {
  if (hits.length <= 1) return hits[0];
  const lastUsedAt = hits.map((u) => u.lastUsedAt).filter((t): t is string => !!t).sort().at(-1);
  return {
    calls: hits.reduce((n, u) => n + u.calls, 0),
    sessions: hits.reduce((n, u) => n + u.sessions, 0),
    ...(lastUsedAt ? { lastUsedAt } : {}),
  };
}

const entryKeys = (entry: SkillEntry): string[] =>
  entry.dirName === entry.name ? [entry.name] : [entry.name, entry.dirName];

export async function loadSkillUsage(
  aliases: SkillNameAliases = new Map(),
  sessionWhere: string[] = [],
): Promise<SkillUsageIndex> {
  const conn = await getConnection();
  const agent = `COALESCE(s.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)})`;
  const rows = await queryRows(
    conn,
    `SELECT ${agent} AS agent,
            ${skillNameFoldSql(agent, 't.skill', aliases)} AS skill,
            count(*) AS calls,
            count(DISTINCT t.session_id) AS sessions,
            strftime(max(t.ts), '%Y-%m-%dT%H:%M:%S.%gZ') AS last_used
     FROM (
       SELECT unnest(string_split(e.skill_names, ',')) AS skill, e.session_id, e.ts
       FROM events e
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND e.skill_names <> ''
     ) t
     JOIN sessions s ON t.session_id = s.id
     WHERE ${["t.skill <> ''", ...sessionWhere].join(' AND ')}
     GROUP BY 1, 2`,
  );

  const index: SkillUsageIndex = new Map();
  for (const r of rows) {
    const rd = readRow(r, 'skills-usage');
    const agent = rd.str('agent');
    const lastUsedAt = rd.str('last_used');
    let byName = index.get(agent);
    if (!byName) {
      byName = new Map();
      index.set(agent, byName);
    }
    byName.set(rd.str('skill'), {
      calls: rd.num('calls'),
      sessions: rd.num('sessions'),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
  }
  return index;
}

function toInstalled(entry: SkillEntry, visibleTo: string[], usage?: SkillUsage): InstalledSkill {
  const sourcePath = contractHome(entry.path);
  const realPath = entry.realPath !== entry.path ? contractHome(entry.realPath) : undefined;
  return {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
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
  collected: { connectorId: string; entries: SkillEntry[] }[],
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

function buildAgentSkills(
  info: SkillsConnectorInfo,
  entries: SkillEntry[],
  byRealPath: Map<string, Set<string>>,
  usage: SkillUsageIndex,
  projectData?: ProjectSkillData,
  home: ConnectorSkillEntries[] = [],
): AgentSkills {
  const usageSignal = hasSkillInvocationSignal(info.id);
  const note = skillUsageAvailabilityNote(info.id);
  const byName = usage.get(info.id);

  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    if (seen.has(entry.realPath)) return false;
    seen.add(entry.realPath);
    return true;
  });

  const usageIn = (entry: SkillEntry, names: Map<string, SkillUsage> | undefined): SkillUsage | undefined => {
    if (!usageSignal) return undefined;
    return mergeUsage(
      entryKeys(entry)
        .map((k) => names?.get(k))
        .filter((u): u is SkillUsage => u !== undefined),
    );
  };
  const usageFor = (entry: SkillEntry): SkillUsage | undefined => usageIn(entry, byName);

  const skills = unique
    .map((entry) => {
      const visibleTo = [...(byRealPath.get(entry.realPath) ?? [])]
        .filter((id) => id !== info.id)
        .sort();
      return toInstalled(entry, visibleTo, usageFor(entry));
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const installedNames = new Set(unique.flatMap((e) => [e.name, e.dirName]));

  const projectUsage = projectData?.usage.get(info.id);
  const projectNames = new Map<string, Set<string>>();
  const projects: ProjectSkills[] = (projectData?.collected ?? [])
    .filter((c) => c.connectorId === info.id)
    .map((c) => {
      const inProject = new Set<string>();
      const own = c.entries.filter((entry) => {
        // A project dir that links to a home skill is that home skill, already listed above.
        if (seen.has(entry.realPath) || inProject.has(entry.realPath)) return false;
        inProject.add(entry.realPath);
        return true;
      });
      projectNames.set(c.project.cwd, new Set(c.entries.flatMap(entryKeys)));
      const names = projectUsage?.get(c.project.cwd);
      // Another repository holding the same dir says nothing about who loads it here.
      const sameProject = agentsByRealPath([
        ...home,
        ...(projectData?.collected ?? []).filter((o) => o.project.cwd === c.project.cwd),
      ]);
      return {
        project: { ...c.project, cwd: contractHome(c.project.cwd) },
        skills: own
          .map((entry) => {
            const visibleTo = [...(sameProject.get(entry.realPath) ?? [])]
              .filter((id) => id !== info.id && projectData?.detected.has(id))
              .sort();
            return toInstalled(entry, visibleTo, usageIn(entry, names));
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .filter((p) => p.skills.length > 0)
    .sort(
      (a, b) =>
        a.project.displayName.localeCompare(b.project.displayName) ||
        a.project.cwd.localeCompare(b.project.cwd),
    );

  // A name is located per project: a skill kept in one repository does not explain its use in another.
  const unlocatedUsage = new Map<string, SkillUsage[]>();
  if (projectUsage) {
    for (const [cwd, names] of projectUsage) {
      const here = projectNames.get(cwd);
      for (const [name, u] of names) {
        if (installedNames.has(name) || here?.has(name)) continue;
        getOrSet(unlocatedUsage, name, () => []).push(u);
      }
    }
  } else {
    for (const [name, u] of byName ?? []) if (!installedNames.has(name)) unlocatedUsage.set(name, [u]);
  }
  const unlocated: UnlocatedSkill[] = usageSignal
    ? [...unlocatedUsage]
        .map(([name, hits]) => ({ name, usage: mergeUsage(hits)! }))
        .sort((a, b) => b.usage.calls - a.usage.calls || a.name.localeCompare(b.name))
    : [];

  return {
    connectorId: info.id,
    label: info.label,
    usageSignal,
    ...(note ? { usageNote: note } : {}),
    skills,
    projects,
    unlocated,
  };
}

function toOverview(info: SkillsConnectorInfo, agent: AgentSkills): SkillsConnectorOverview {
  const all = [...agent.skills, ...agent.projects.flatMap((p) => p.skills)];
  const installed = all.length;
  const used = all.filter((s) => (s.usage?.calls ?? 0) > 0).length;

  const latest = all.reduce<InstalledSkill | undefined>((best, s) => {
    if (!best) return s;
    if (s.updatedAt > best.updatedAt) return s;
    if (s.updatedAt === best.updatedAt && s.name < best.name) return s;
    return best;
  }, undefined);

  return {
    connectorId: info.id,
    label: info.label,
    supported: info.supported,
    usageSignal: agent.usageSignal,
    installed,
    used,
    neverUsed: agent.usageSignal ? installed - used : 0,
    unlocated: agent.unlocated.length,
    ...(latest
      ? {
          preview: {
            name: latest.name,
            ...(latest.description ? { description: latest.description } : {}),
          },
        }
      : {}),
  };
}

export function buildSkillsResponse(
  connectorInfos: SkillsConnectorInfo[],
  collected: ConnectorSkillEntries[],
  usage: SkillUsageIndex,
  projectData?: ProjectSkillData,
): SkillsResponse {
  const byRealPath = agentsByRealPath(collected);
  const entriesById = new Map(collected.map((c) => [c.connectorId, c.entries]));

  const byConnector = new Map<string, AgentSkills>();
  const overviews: SkillsConnectorOverview[] = [];
  for (const info of connectorInfos) {
    const agent = buildAgentSkills(
      info,
      entriesById.get(info.id) ?? [],
      byRealPath,
      usage,
      projectData,
      collected,
    );
    byConnector.set(info.id, agent);
    overviews.push(toOverview(info, agent));
  }

  const rank = (o: SkillsConnectorOverview) =>
    o.supported && o.installed > 0 ? 0 : o.supported ? 1 : 2;
  overviews.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));

  const agents = overviews
    .filter((o) => o.supported)
    .map((o) => byConnector.get(o.connectorId))
    .filter((a): a is AgentSkills => a !== undefined);

  return { connectors: overviews, agents, securityChecks: false };
}

export async function collectSkills(): Promise<SkillsResponse> {
  const collected = collectInstalledSkills();
  const usage = await loadSkillUsage(skillNameAliases(collected));
  const infos = detectedConnectors(
    collected
      .filter((c) => c.entries.some((e) => e.origin !== 'shared'))
      .map((c) => c.connectorId),
  ).map((c): SkillsConnectorInfo => ({ id: c.id, label: c.label, supported: Boolean(c.skills) }));
  const detected = new Set(infos.map((i) => i.id));
  const projectData: ProjectSkillData = {
    collected: collectProjectSkills(await localProjects(), detected),
    usage: await loadProjectSkillUsage(),
    detected,
  };
  return buildSkillsResponse(infos, collected, usage, projectData);
}
