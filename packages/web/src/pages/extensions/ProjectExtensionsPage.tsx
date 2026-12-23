import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  ExtensionsResponse,
  InstalledMcpServer,
  InstalledSkill,
  ProjectRef,
  SkillsResponse,
  SkillUsage,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { ErrorBox, Spinner } from '../../components';
import { isBenignError } from '../memory/shared.js';
import {
  AgentsCell,
  LastUsed,
  LocationCell,
  McpCheckCell,
  McpKeysCell,
  mcpKeys,
  mcpLaunch,
  McpLaunchCell,
  McpNameCell,
  McpSourceCell,
  SecurityChecksOff,
  SkillCheckCell,
  SkillNameCell,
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

interface ProjectMcpRow {
  server: InstalledMcpServer;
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
      if (server.scope !== 'project' || server.projectRef?.id !== projectId) continue;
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

export function ProjectExtensionsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>();

  const [skillData, setSkillData] = useState<SkillsResponse | null>(null);
  const [extData, setExtData] = useState<ExtensionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([api.skills(controller.signal), api.extensions(controller.signal)])
      .then(([skills, ext]) => {
        setSkillData(skills);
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
      {skills.length === 0 && servers.length === 0 ? (
        <p className="tv-muted">No skills or MCP servers found in this project&rsquo;s directory on this machine.</p>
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
          <div className="tv-ext__heading">
            <h2 className="tv-skills__section-title">Skills</h2>
            <span className="tv-muted">{skills.length}</span>
          </div>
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

      {servers.length > 0 ? (
        <section className="tv-skills__section">
          <div className="tv-ext__heading">
            <h2 className="tv-skills__section-title">MCP servers</h2>
            <span className="tv-muted">{servers.length}</span>
          </div>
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

      <p className="tv-skills__note tv-ext__footnote tv-muted">
        Home-directory skills and servers also load here. See them per agent under{' '}
        <Link to="/extensions">Extensions</Link>.
      </p>
    </div>
  );
}
