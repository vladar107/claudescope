import type {
  AgentSubagents,
  InstalledSubagent,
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

function agentsByRealPath(collected: ConnectorSubagentEntries[]): Map<string, Set<string>> {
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

function usageKeys(entry: SubagentEntry, reserved: Set<string>): string[] {
  const keys = [entry.name];
  for (const alias of entry.aliases) {
    if (keys.includes(alias) || reserved.has(alias)) continue;
    keys.push(alias);
  }
  return keys;
}

function buildAgentSubagents(
  info: SubagentsConnectorInfo,
  entries: SubagentEntry[],
  byRealPath: Map<string, Set<string>>,
  usage: SubagentUsageIndex,
): AgentSubagents {
  const usageSignal = hasSubagentInvocationSignal(info.id);
  const note = subagentUsageAvailabilityNote(info.id);
  const byName = usage.get(info.id);

  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    if (seen.has(entry.realPath)) return false;
    seen.add(entry.realPath);
    return true;
  });
  const reserved = new Set(unique.map((e) => e.name));
  const aliasSeen = new Set<string>();
  for (const e of unique) {
    for (const alias of new Set(e.aliases)) {
      if (aliasSeen.has(alias)) reserved.add(alias);
      aliasSeen.add(alias);
    }
  }

  const usageFor = (keys: string[]): SkillUsage | undefined => {
    if (!usageSignal) return undefined;
    const hits = keys.map((k) => byName?.get(k)).filter((u): u is SkillUsage => u !== undefined);
    if (hits.length === 0) return undefined;
    if (hits.length === 1) return hits[0];
    const lastUsedAt = hits.map((u) => u.lastUsedAt).filter((t): t is string => !!t).sort().at(-1);
    return {
      calls: hits.reduce((n, u) => n + u.calls, 0),
      sessions: hits.reduce((n, u) => n + u.sessions, 0),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    };
  };

  const definedNames = new Set<string>();
  const subagents = unique
    .map((entry) => {
      const keys = usageKeys(entry, reserved);
      for (const k of keys) definedNames.add(k);
      const visibleTo = [...(byRealPath.get(entry.realPath) ?? [])]
        .filter((id) => id !== info.id)
        .sort();
      return toInstalled(entry, visibleTo, usageFor(keys));
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const unlocated: UnlocatedSubagent[] = usageSignal
    ? [...(byName?.entries() ?? [])]
        .filter(([name]) => !definedNames.has(name))
        .map(([name, u]) => ({ name, usage: u }))
        .sort((a, b) => b.usage.calls - a.usage.calls || a.name.localeCompare(b.name))
    : [];

  return {
    connectorId: info.id,
    label: info.label,
    usageSignal,
    ...(note ? { usageNote: note } : {}),
    subagents,
    unlocated,
  };
}

function toOverview(info: SubagentsConnectorInfo, agent: AgentSubagents): SubagentsConnectorOverview {
  const installed = agent.subagents.length;
  const used = agent.subagents.filter((s) => (s.usage?.calls ?? 0) > 0).length;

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
): SubagentsResponse {
  const byRealPath = agentsByRealPath(collected);
  const entriesById = new Map(collected.map((c) => [c.connectorId, c.entries]));

  const byConnector = new Map<string, AgentSubagents>();
  const overviews: SubagentsConnectorOverview[] = [];
  for (const info of connectorInfos) {
    const agent = buildAgentSubagents(info, entriesById.get(info.id) ?? [], byRealPath, usage);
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
  return buildSubagentsResponse(infos, collected, usage);
}
