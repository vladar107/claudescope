import type { ProjectRef, SkillPlugin, SkillUsage } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { connectors, detectedConnectors } from '../../connectors/registry.js';
import type { AgentConnector, SkillEntry, SubagentEntry } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { DEFAULT_CONNECTOR_ID } from '../agents/capabilities.js';
import { toolCallRowsSql } from '../../db/counting-rules.js';
import { localProjects } from '../projects/local.js';
import { getOrSet, loadProjectUsage, mergeUsage, type ProjectUsageIndex } from './project-usage.js';

// Skills and subagents are one thing to the index: named definitions on disk whose use the transcripts record.
type DefinitionEntry = SkillEntry | SubagentEntry;

export interface DefinitionKind<E extends DefinitionEntry> {
  noun: 'skills' | 'subagents';
  usageColumn: 'skill_names' | 'subagent_names';
  home(c: AgentConnector): (() => E[]) | undefined;
  project(c: AgentConnector): ((projectDir: string) => E[]) | undefined;
  identity(entry: E): string;
  // The recorded names that count as a use of each entry; `home` holds the home dir's entries for a project's.
  usageKeys(entries: E[], home?: E[]): Map<E, string[]>;
  // The names a project accounts for, given all its entries and those not already listed for the home dir.
  projectNames(all: E[], ownKeys: Map<E, string[]>): Iterable<string>;
  hasUsageSignal(connectorId: string): boolean;
  usageNote(connectorId: string): string | undefined;
}

export interface ConnectorEntries<E> {
  connectorId: string;
  entries: E[];
}

export interface ConnectorProjectEntries<E> extends ConnectorEntries<E> {
  project: ProjectRef;
}

export interface ConnectorInfo {
  id: string;
  label: string;
  supported: boolean;
}

export interface ProjectData<E> {
  collected: ConnectorProjectEntries<E>[];
  usage: ProjectUsageIndex;
  detected: ReadonlySet<string>;
}

export type UsageIndex = Map<string, Map<string, SkillUsage>>;

export function collectInstalled<E extends DefinitionEntry>(kind: DefinitionKind<E>): ConnectorEntries<E>[] {
  const out: ConnectorEntries<E>[] = [];
  for (const c of connectors) {
    const read = kind.home(c);
    if (!read) continue;
    let entries: E[] = [];
    try {
      entries = read();
    } catch (err) {
      console.warn(`[${kind.noun}] ${c.id} ${kind.noun} failed:`, err);
    }
    out.push({ connectorId: c.id, entries });
  }
  return out;
}

// `only` keeps an agent that is not installed from appearing because a repository holds a dir it would read.
export function collectInProjects<E extends DefinitionEntry>(
  kind: DefinitionKind<E>,
  projects: ProjectRef[],
  only?: ReadonlySet<string>,
): ConnectorProjectEntries<E>[] {
  const out: ConnectorProjectEntries<E>[] = [];
  for (const c of connectors) {
    const read = kind.project(c);
    if (!read || (only && !only.has(c.id))) continue;
    for (const project of projects) {
      let entries: E[] = [];
      try {
        entries = read(project.cwd);
      } catch (err) {
        console.warn(`[${kind.noun}] ${c.id} project ${kind.noun} failed:`, err);
      }
      if (entries.length > 0) out.push({ connectorId: c.id, project, entries });
    }
  }
  return out;
}

export async function loadUsage(
  column: 'skill_names' | 'subagent_names',
  sessionWhere: string[] = [],
  foldName: (agentExpr: string, nameExpr: string) => string = (_agent, name) => name,
): Promise<UsageIndex> {
  const agent = `COALESCE(s.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)})`;
  const rows = await queryRows(
    await getConnection(),
    `SELECT ${agent} AS agent,
            ${foldName(agent, 't.name')} AS name,
            count(*) AS calls,
            count(DISTINCT t.session_id) AS sessions,
            strftime(max(t.ts), '%Y-%m-%dT%H:%M:%S.%gZ') AS last_used
     FROM (
       SELECT unnest(string_split(e.${column}, ',')) AS name, e.session_id, e.ts
       FROM events e
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND e.${column} <> ''
     ) t
     JOIN sessions s ON t.session_id = s.id
     WHERE ${["t.name <> ''", ...sessionWhere].join(' AND ')}
     GROUP BY 1, 2`,
  );
  const index: UsageIndex = new Map();
  for (const r of rows) {
    const rd = readRow(r, `${column} usage`);
    const lastUsedAt = rd.str('last_used');
    getOrSet(index, rd.str('agent'), () => new Map<string, SkillUsage>()).set(rd.str('name'), {
      calls: rd.num('calls'),
      sessions: rd.num('sessions'),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
  }
  return index;
}

function agentsByRealPath(collected: ConnectorEntries<DefinitionEntry>[]): Map<string, Set<string>> {
  const byRealPath = new Map<string, Set<string>>();
  for (const { connectorId, entries } of collected) {
    for (const entry of entries) getOrSet(byRealPath, entry.realPath, () => new Set<string>()).add(connectorId);
  }
  return byRealPath;
}

export interface Installed<Origin> {
  name: string;
  description?: string;
  model?: string;
  origin: Origin;
  plugin?: SkillPlugin;
  sourcePath: string;
  realPath?: string;
  updatedAt: string;
  visibleTo: string[];
  usage?: SkillUsage;
  usageUnknown?: true;
}

function toInstalled<E extends DefinitionEntry>(entry: E, visibleTo: string[], usage?: SkillUsage): Installed<E['origin']> {
  const sourcePath = contractHome(entry.path);
  const realPath = entry.realPath !== entry.path ? contractHome(entry.realPath) : undefined;
  return {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    ...('model' in entry && entry.model ? { model: entry.model } : {}),
    origin: entry.origin,
    ...(entry.plugin ? { plugin: entry.plugin } : {}),
    sourcePath,
    ...(realPath ? { realPath } : {}),
    updatedAt: entry.updatedAt,
    visibleTo,
    ...(usage ? { usage } : 'usageUnknown' in entry && entry.usageUnknown ? { usageUnknown: true } : {}),
  };
}

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

export interface AgentInventory<E extends DefinitionEntry> {
  connectorId: string;
  label: string;
  usageSignal: boolean;
  usageNote?: string;
  items: Installed<E['origin']>[];
  projects: { project: ProjectRef; items: Installed<E['origin']>[] }[];
  unlocated: { name: string; usage: SkillUsage }[];
}

function agentInventory<E extends DefinitionEntry>(
  kind: DefinitionKind<E>,
  info: ConnectorInfo,
  home: ConnectorEntries<E>[],
  usage: UsageIndex,
  projectData: ProjectData<E> | undefined,
): AgentInventory<E> {
  const usageSignal = kind.hasUsageSignal(info.id);
  const note = kind.usageNote(info.id);
  const homeUsage = usage.get(info.id);

  const usageOf = (keys: string[], names: Map<string, SkillUsage> | undefined): SkillUsage | undefined =>
    usageSignal
      ? mergeUsage(keys.map((k) => names?.get(k)).filter((u): u is SkillUsage => u !== undefined))
      : undefined;

  const seen = new Set<string>();
  const unique = (home.find((c) => c.connectorId === info.id)?.entries ?? []).filter((entry) => {
    const key = kind.identity(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const homeKeys = kind.usageKeys(unique);
  const homeAgents = agentsByRealPath(home);
  const othersIn = (agents: Map<string, Set<string>>, entry: E): string[] =>
    [...(agents.get(entry.realPath) ?? [])].filter((id) => id !== info.id).sort();

  const items = unique
    .map((entry) => toInstalled(entry, othersIn(homeAgents, entry), usageOf(homeKeys.get(entry)!, homeUsage)))
    .sort(byName);

  const homeNames = new Set([...homeKeys.values()].flat());

  const projectUsage = projectData?.usage.get(info.id);
  const projectNames = new Map<string, Set<string>>();
  const projects = (projectData?.collected ?? [])
    .filter((c) => c.connectorId === info.id)
    .map((c) => {
      const inProject = new Set<string>();
      const own = c.entries.filter((entry) => {
        // A project entry that links to a home definition is that definition, already listed above.
        const key = kind.identity(entry);
        if (seen.has(key) || inProject.has(key)) return false;
        inProject.add(key);
        return true;
      });
      const keys = kind.usageKeys(own, unique);
      projectNames.set(c.project.cwd, new Set(kind.projectNames(c.entries, keys)));
      const names = projectUsage?.get(c.project.cwd);
      // Another repository holding the same dir says nothing about who loads it here.
      const sameProject = agentsByRealPath([
        ...home,
        ...(projectData?.collected ?? []).filter((o) => o.project.cwd === c.project.cwd),
      ]);
      return {
        project: { ...c.project, cwd: contractHome(c.project.cwd) },
        items: own
          .map((entry) => {
            const visibleTo = othersIn(sameProject, entry).filter((id) => projectData?.detected.has(id));
            return toInstalled(entry, visibleTo, usageOf(keys.get(entry)!, names));
          })
          .sort(byName),
      };
    })
    .filter((p) => p.items.length > 0)
    .sort(
      (a, b) =>
        a.project.displayName.localeCompare(b.project.displayName) ||
        a.project.cwd.localeCompare(b.project.cwd),
    );

  // A name is located per project: a definition in one repository does not explain its use in another.
  const unlocatedUsage = new Map<string, SkillUsage[]>();
  for (const [cwd, names] of projectUsage ?? [['', homeUsage ?? new Map<string, SkillUsage>()] as const]) {
    const here = projectNames.get(cwd);
    for (const [name, u] of names) {
      if (homeNames.has(name) || here?.has(name)) continue;
      getOrSet(unlocatedUsage, name, () => []).push(u);
    }
  }
  const unlocated = usageSignal
    ? [...unlocatedUsage]
        .map(([name, hits]) => ({ name, usage: mergeUsage(hits)! }))
        .sort((a, b) => b.usage.calls - a.usage.calls || byName(a, b))
    : [];

  return {
    connectorId: info.id,
    label: info.label,
    usageSignal,
    ...(note ? { usageNote: note } : {}),
    items,
    projects,
    unlocated,
  };
}

export interface InventoryOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
}

export const allItems = <E extends DefinitionEntry>(agent: AgentInventory<E>): Installed<E['origin']>[] => [
  ...agent.items,
  ...agent.projects.flatMap((p) => p.items),
];

function toOverview<E extends DefinitionEntry>(info: ConnectorInfo, agent: AgentInventory<E>): InventoryOverview {
  const all = allItems(agent);
  const used = all.filter((s) => (s.usage?.calls ?? 0) > 0).length;
  const unknown = all.filter((s) => s.usageUnknown).length;
  return {
    connectorId: info.id,
    label: info.label,
    supported: info.supported,
    usageSignal: agent.usageSignal,
    installed: all.length,
    used,
    neverUsed: agent.usageSignal ? all.length - used - unknown : 0,
    unlocated: agent.unlocated.length,
  };
}

export function buildInventory<E extends DefinitionEntry>(
  kind: DefinitionKind<E>,
  infos: ConnectorInfo[],
  home: ConnectorEntries<E>[],
  usage: UsageIndex,
  projectData?: ProjectData<E>,
): { overview: InventoryOverview; agent: AgentInventory<E> }[] {
  const rank = (o: InventoryOverview): number => (o.supported && o.installed > 0 ? 0 : o.supported ? 1 : 2);
  return infos
    .map((info) => {
      const agent = agentInventory(kind, info, home, usage, projectData);
      return { overview: toOverview(info, agent), agent };
    })
    .sort((a, b) => rank(a.overview) - rank(b.overview) || a.overview.label.localeCompare(b.overview.label));
}

export async function collectInventory<E extends DefinitionEntry>(
  kind: DefinitionKind<E>,
  home: ConnectorEntries<E>[],
): Promise<{ infos: ConnectorInfo[]; projectData: ProjectData<E> }> {
  const infos = detectedConnectors(
    home.filter((c) => c.entries.some((e) => e.origin !== 'shared')).map((c) => c.connectorId),
  ).map((c): ConnectorInfo => ({ id: c.id, label: c.label, supported: kind.home(c) !== undefined }));
  const detected = new Set(infos.map((i) => i.id));
  return {
    infos,
    projectData: {
      collected: collectInProjects(kind, await localProjects(), detected),
      usage: await loadProjectUsage(kind.usageColumn),
      detected,
    },
  };
}
