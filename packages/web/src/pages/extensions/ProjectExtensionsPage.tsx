import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  ExtensionsResponse,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  InstalledSkill,
  InstalledSubagent,
  ProjectRef,
  SkillsResponse,
  SkillUsage,
  SubagentsResponse,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { ErrorBox, Spinner } from '../../components';
import { isBenignError } from '../memory/shared.js';
import {
  AgentsCell,
  HookEventCell,
  HookHandlerCell,
  HookMatcherCell,
  HookTimeoutCell,
  LastUsed,
  LocationCell,
  McpCheckCell,
  McpKeysCell,
  mcpKeys,
  mcpLaunch,
  McpLaunchCell,
  McpNameCell,
  McpSourceCell,
  ModelCell,
  PluginContentsCell,
  PluginNameCell,
  PluginStatusCell,
  SecurityChecksOff,
  SkillCheckCell,
  SkillNameCell,
  SourceCell,
  UsesCell,
} from './cells.js';
import { usePendingChecks } from './usePendingChecks.js';
import './extensions.css';

interface ProjectSkillRow {
  skill: InstalledSkill;
  project: ProjectRef;
  loadedBy: string[];
  usage?: SkillUsage;
  naTitle?: string;
}

interface ProjectSubagentRow {
  subagent: InstalledSubagent;
  project: ProjectRef;
  loadedBy: string[];
  usage?: SkillUsage;
  naTitle?: string;
}

interface ProjectMcpRow {
  server: InstalledMcpServer;
  loadedBy: string[];
}

interface LoadedRow<T> {
  item: T;
  loadedBy: string[];
}

function addUsage(a: SkillUsage | undefined, b: SkillUsage | undefined): SkillUsage | undefined {
  if (!a || !b) return a ?? b;
  const lastUsedAt = [a.lastUsedAt, b.lastUsedAt].filter((t): t is string => !!t).sort().at(-1);
  return {
    calls: a.calls + b.calls,
    sessions: a.sessions + b.sessions,
    ...(lastUsedAt ? { lastUsedAt } : {}),
  };
}

function projectSkillRows(data: SkillsResponse, projectId: string): ProjectSkillRow[] {
  const rows = new Map<string, ProjectSkillRow>();
  for (const agent of data.agents) {
    const naTitle = agent.usageSignal
      ? undefined
      : (agent.usageNote ?? `${agent.label}'s format records no skill invocation`);
    for (const { project, skills } of agent.projects) {
      if (project.id !== projectId) continue;
      for (const skill of skills) {
        const key = skill.realPath ?? skill.sourcePath;
        const row = rows.get(key) ?? { skill, project, loadedBy: [] };
        row.loadedBy.push(agent.connectorId);
        row.usage = addUsage(row.usage, skill.usage);
        row.naTitle ??= naTitle;
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name));
}

function projectMcpRows(data: ExtensionsResponse, projectId: string): ProjectMcpRow[] {
  const rows = new Map<string, ProjectMcpRow>();
  for (const agent of data.agents) {
    for (const server of agent.mcpServers ?? []) {
      if (server.projectRef?.id !== projectId) continue;
      // One home config can define the same name twice for this project: for the repo and for a worktree.
      const key = JSON.stringify([
        server.sourcePath,
        server.name,
        server.transport,
        mcpLaunch(server),
        mcpKeys(server),
        server.enabled !== false,
      ]);
      const row = rows.get(key) ?? { server, loadedBy: [] };
      if (!row.loadedBy.includes(agent.connectorId)) row.loadedBy.push(agent.connectorId);
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort((a, b) => a.server.name.localeCompare(b.server.name));
}

function projectSubagentRows(data: SubagentsResponse, projectId: string): ProjectSubagentRow[] {
  const rows = new Map<string, ProjectSubagentRow>();
  for (const agent of data.agents) {
    const naTitle = agent.usageSignal
      ? undefined
      : (agent.usageNote ?? `${agent.label}'s format records no subagent spawn`);
    for (const { project, subagents } of agent.projects) {
      if (project.id !== projectId) continue;
      for (const subagent of subagents) {
        const key = JSON.stringify([subagent.realPath ?? subagent.sourcePath, subagent.name]);
        const row = rows.get(key) ?? { subagent, project, loadedBy: [] };
        row.loadedBy.push(agent.connectorId);
        row.usage = addUsage(row.usage, subagent.usage);
        row.naTitle ??= naTitle;
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.subagent.name.localeCompare(b.subagent.name));
}

// Several agents read the same file; the repeats of one agent are real entries and stay separate rows.
function projectRows<T extends { projectRef?: ProjectRef }>(
  lists: { connectorId: string; items: T[] | null }[],
  projectId: string,
  identity: (item: T) => unknown[],
): LoadedRow<T>[] {
  const rows = new Map<string, LoadedRow<T>>();
  for (const { connectorId, items } of lists) {
    const repeats = new Map<string, number>();
    for (const item of items ?? []) {
      if (item.projectRef?.id !== projectId) continue;
      const id = JSON.stringify(identity(item));
      const nth = repeats.get(id) ?? 0;
      repeats.set(id, nth + 1);
      const key = `${nth}:${id}`;
      const row = rows.get(key) ?? { item, loadedBy: [] };
      row.loadedBy.push(connectorId);
      rows.set(key, row);
    }
  }
  return [...rows.values()];
}

function projectHookRows(data: ExtensionsResponse, projectId: string): LoadedRow<InstalledHook>[] {
  return projectRows(
    data.agents.map((a) => ({ connectorId: a.connectorId, items: a.hooks })),
    projectId,
    (h) => [h.sourcePath, h.event, h.matcher, h.type, h.command, h.url, h.timeoutSec],
  ).sort((a, b) => a.item.event.localeCompare(b.item.event));
}

function projectPluginRows(data: ExtensionsResponse, projectId: string): LoadedRow<InstalledPlugin>[] {
  return projectRows(
    data.agents.map((a) => ({ connectorId: a.connectorId, items: a.plugins })),
    projectId,
    // Each agent has its own installed copy, so version and contents can differ for one switch.
    (p) => [p.sourcePath, p.name, p.marketplace, p.enabled, p.installed, p.version, p.contents],
  ).sort((a, b) => a.item.name.localeCompare(b.item.name));
}

function SectionHeading({ title, count }: { title: string; count: number }) {
  return (
    <div className="tv-ext__heading">
      <h2 className="tv-skills__section-title">{title}</h2>
      <span className="tv-muted">{count}</span>
    </div>
  );
}

export function ProjectExtensionsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>();

  const [skillData, setSkillData] = useState<SkillsResponse | null>(null);
  const [subData, setSubData] = useState<SubagentsResponse | null>(null);
  const [extData, setExtData] = useState<ExtensionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([
      api.skills(controller.signal),
      api.subagents(controller.signal),
      api.extensions(controller.signal),
    ])
      .then(([skills, subs, ext]) => {
        setSkillData(skills);
        setSubData(subs);
        setExtData(ext);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (isBenignError(err)) return;
        setError(err);
        setLoading(false);
      });
    return () => controller.abort();
  }, [reloadKey]);

  const skills = useMemo(
    () => (skillData ? projectSkillRows(skillData, projectId) : []),
    [skillData, projectId],
  );
  const servers = useMemo(() => (extData ? projectMcpRows(extData, projectId) : []), [extData, projectId]);
  const subagents = useMemo(
    () => (subData ? projectSubagentRows(subData, projectId) : []),
    [subData, projectId],
  );
  const hooks = useMemo(() => (extData ? projectHookRows(extData, projectId) : []), [extData, projectId]);
  const plugins = useMemo(() => (extData ? projectPluginRows(extData, projectId) : []), [extData, projectId]);
  const total = skills.length + subagents.length + servers.length + hooks.length + plugins.length;
  const mcpServers = useMemo(() => servers.map((r) => r.server), [servers]);
  const securityChecks = extData?.securityChecks ?? false;
  usePendingChecks(mcpServers, api.extensions, setExtData);
  const skillChecks = skillData?.securityChecks ?? false;
  const installedSkills = useMemo(() => skills.map((r) => r.skill), [skills]);
  usePendingChecks(installedSkills, api.skills, setSkillData);

  if (loading) return <Spinner size="lg" label="Loading extensions…" />;
  if (error) {
    return (
      <ErrorBox error={error} title="Failed to load extensions" onRetry={() => setReloadKey((k) => k + 1)} />
    );
  }

  return (
    <div className="tv-skills">
      {total === 0 ? (
        <p className="tv-muted">
          No skills, subagents, MCP servers, hooks or plugins found in this project&rsquo;s directory on this
          machine.
        </p>
      ) : (
        <p className="tv-skills__note tv-muted">
          What this repository adds on top of each agent&rsquo;s home setup. Read live from the project directory
          on this machine.
        </p>
      )}

      {(skills.length > 0 && !skillChecks) || (servers.length > 0 && !securityChecks) ? (
        <SecurityChecksOff />
      ) : null}

      {skills.length > 0 ? (
        <section className="tv-skills__section">
          <SectionHeading title="Skills" count={skills.length} />
          <div className="tv-skills__scroll">
            <table
              className={
                skillChecks
                  ? 'tv-skills__table tv-ext__project-skills tv-ext__checked'
                  : 'tv-skills__table tv-ext__project-skills'
              }
            >
              <thead>
                <tr>
                  <th>Skill</th>
                  <th>Loaded by</th>
                  <th>Location in project</th>
                  {skillChecks ? <th>Check</th> : null}
                  <th className="tv-skills__num">Uses here</th>
                  <th className="tv-skills__num">Last used</th>
                </tr>
              </thead>
              <tbody>
                {skills.map(({ skill, project, loadedBy, usage, naTitle }) => (
                  <tr key={skill.sourcePath} className="tv-skills__row">
                    <SkillNameCell skill={skill} />
                    <AgentsCell connectorIds={loadedBy} />
                    <LocationCell skill={skill} project={project} />
                    {skillChecks ? <SkillCheckCell skill={skill} /> : null}
                    <UsesCell usage={usage} usageSignal={!!usage || !naTitle} naTitle={naTitle ?? ''} />
                    <td className="tv-skills__num">
                      <LastUsed iso={usage?.lastUsedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {subagents.length > 0 ? (
        <section className="tv-skills__section">
          <SectionHeading title="Subagents" count={subagents.length} />
          <div className="tv-skills__scroll">
            <table className="tv-skills__table">
              <thead>
                <tr>
                  <th>Subagent</th>
                  <th>Loaded by</th>
                  <th>Model</th>
                  <th>Location in project</th>
                  <th className="tv-skills__num">Uses here</th>
                  <th className="tv-skills__num">Last used</th>
                </tr>
              </thead>
              <tbody>
                {subagents.map(({ subagent, project, loadedBy, usage, naTitle }) => (
                  <tr key={`${subagent.sourcePath}:${subagent.name}`} className="tv-skills__row">
                    <SkillNameCell skill={subagent} />
                    <AgentsCell connectorIds={loadedBy} />
                    <ModelCell model={subagent.model} />
                    <LocationCell skill={subagent} project={project} />
                    <UsesCell usage={usage} usageSignal={!!usage || !naTitle} naTitle={naTitle ?? ''} />
                    <td className="tv-skills__num">
                      <LastUsed iso={usage?.lastUsedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {servers.length > 0 ? (
        <section className="tv-skills__section">
          <SectionHeading title="MCP servers" count={servers.length} />
          <div className="tv-skills__scroll">
            <table className={securityChecks ? 'tv-skills__table tv-ext__checked' : 'tv-skills__table'}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Loaded by</th>
                  <th>Transport</th>
                  <th>Launch</th>
                  {securityChecks ? <th>Check</th> : null}
                  <th>Env / headers</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {servers.map(({ server, loadedBy }, i) => (
                  <tr key={`${server.sourcePath}:${server.name}:${i}`} className="tv-skills__row">
                    <McpNameCell server={server} />
                    <AgentsCell connectorIds={loadedBy} />
                    <td>{server.transport}</td>
                    <McpLaunchCell server={server} />
                    {securityChecks ? <McpCheckCell server={server} /> : null}
                    <McpKeysCell server={server} />
                    <McpSourceCell server={server} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {hooks.length > 0 ? (
        <section className="tv-skills__section">
          <SectionHeading title="Hooks" count={hooks.length} />
          <div className="tv-skills__scroll">
            <table className="tv-skills__table">
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Loaded by</th>
                  <th>Matcher</th>
                  <th>Handler</th>
                  <th>Timeout</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {hooks.map(({ item: hook, loadedBy }, i) => (
                  <tr key={`${hook.sourcePath}:${hook.event}:${i}`} className="tv-skills__row">
                    <HookEventCell hook={hook} />
                    <AgentsCell connectorIds={loadedBy} />
                    <HookMatcherCell hook={hook} />
                    <HookHandlerCell hook={hook} />
                    <HookTimeoutCell hook={hook} />
                    <SourceCell item={hook} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {plugins.length > 0 ? (
        <section className="tv-skills__section">
          <SectionHeading title="Plugins" count={plugins.length} />
          <div className="tv-skills__scroll">
            <table className="tv-skills__table">
              <thead>
                <tr>
                  <th>Plugin</th>
                  <th>Loaded by</th>
                  <th>Contents</th>
                  <th>Status</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {plugins.map(({ item: plugin, loadedBy }, i) => (
                  <tr key={`${plugin.sourcePath}:${plugin.name}:${i}`} className="tv-skills__row">
                    <PluginNameCell plugin={plugin} />
                    <AgentsCell connectorIds={loadedBy} />
                    <PluginContentsCell plugin={plugin} />
                    <PluginStatusCell plugin={plugin} />
                    <SourceCell item={plugin} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <p className="tv-skills__note tv-ext__footnote tv-muted">
        Home-directory skills, subagents, servers, hooks and plugins also load here. See them per agent under{' '}
        <Link to="/extensions">Extensions</Link>.
      </p>
    </div>
  );
}
