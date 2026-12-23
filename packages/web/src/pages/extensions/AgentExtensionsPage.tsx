import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  AgentExtensions,
  AgentSkills,
  AgentSubagents,
  ExtensionsResponse,
  SkillsResponse,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { AgentBadge, agentLabel, ErrorBox, formatCount, Spinner } from '../../components';
import { formatDate, formatDateTime } from '../browse/format.js';
import { useExtensions } from './useExtensions.js';
import { plural, SecurityChecksOff } from './cells.js';
import { usePendingChecks } from './usePendingChecks.js';
import { sortRows, type SortKey, type SortState } from './sorting.js';
import { HooksTable, McpTable, PluginsTable, ProjectLink, SkillsTable, SubagentsPanel, type SubagentRow } from './tables.js';
import './extensions.css';

export function AgentExtensionsPage() {
  const { connectorId = '' } = useParams<{ connectorId: string }>();

  const { data: loaded, loading, error, reload, patch } = useExtensions();
  const data = loaded?.skills;
  const subData = loaded?.subagents;
  const extData = loaded?.extensions;
  const setSkills = useCallback((skills: SkillsResponse) => patch({ skills }), [patch]);
  const setExtensions = useCallback((extensions: ExtensionsResponse) => patch({ extensions }), [patch]);
  const [sort, setSort] = useState<SortState>({ key: 'name', dir: 'asc' });

  const label = agentLabel(connectorId);
  const agent: AgentSkills | undefined = useMemo(
    () => data?.agents.find((a) => a.connectorId === connectorId),
    [data, connectorId],
  );

  const subAgent: AgentSubagents | undefined = useMemo(
    () => subData?.agents.find((a) => a.connectorId === connectorId),
    [subData, connectorId],
  );

  const ext: AgentExtensions | undefined = useMemo(
    () => extData?.agents.find((a) => a.connectorId === connectorId),
    [extData, connectorId],
  );

  const subagents = useMemo(() => {
    const inProjects = subAgent?.projects.flatMap((p) =>
      p.subagents.map((s): SubagentRow => ({ ...s, project: p.project })),
    );
    return sortRows<SubagentRow>([...(subAgent?.subagents ?? []), ...(inProjects ?? [])], sort);
  }, [subAgent, sort]);

  const onSort = (key: SortKey) =>
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'name' ? 'asc' : 'desc' },
    );

  const mcpServers = ext?.mcpServers ?? null;
  const securityChecks = extData?.securityChecks ?? false;
  usePendingChecks(mcpServers ?? [], api.extensions, setExtensions);
  const skillChecks = data?.securityChecks ?? false;
  const allSkills = useMemo(
    () => (agent ? [...agent.skills, ...agent.projects.flatMap((p) => p.skills)] : []),
    [agent],
  );
  usePendingChecks(allSkills, api.skills, setSkills);
  const hooks = ext?.hooks ?? null;
  const plugins = ext?.plugins ?? null;
  const homeSkillCount = agent?.skills.length ?? 0;
  const projectSkillCount = agent?.projects.reduce((n, p) => n + p.skills.length, 0) ?? 0;
  const skillCount = homeSkillCount + projectSkillCount;
  const subagentCount = subagents.length;
  const lists = { mcp: mcpServers, hooks, plugins };

  const [searchParams, setSearchParams] = useSearchParams();
  const tab = parseTab(searchParams.get('tab'));
  const selectTab = (t: Tab) => setSearchParams(t === 'skills' ? {} : { tab: t }, { replace: true });

  return (
    <section className="tv-skills">
      <div className="tv-browse__crumbs">
        <Link to="/extensions" className="tv-linkbtn">
          ← Extensions
        </Link>
      </div>

      <header className="tv-skills__head">
        <AgentBadge connectorId={connectorId} />
        <h1 className="tv-page-title" style={{ marginBottom: 0 }}>
          {label}
        </h1>
      </header>

      {loading ? (
        <Spinner size="lg" label="Loading extensions…" />
      ) : error ? (
        <ErrorBox
          error={error}
          title="Failed to load extensions"
          onRetry={reload}
        />
      ) : !agent && !subAgent && !ext ? (
        <p className="tv-muted">No extensions found for this agent yet.</p>
      ) : (
        <>
          <div className="tv-ext__tabs" role="tablist" aria-label="Extension kinds">
            {TABS.map((t) => {
              const count =
                t.id === 'skills'
                  ? agent
                    ? skillCount
                    : null
                  : t.id === 'subagents'
                    ? subAgent
                      ? subagentCount
                      : null
                    : (lists[t.id]?.length ?? null);
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  id={`tab-${t.id}`}
                  aria-selected={tab === t.id}
                  aria-controls={`panel-${t.id}`}
                  className={tab === t.id ? 'tv-tab is-active' : 'tv-tab'}
                  onClick={() => selectTab(t.id)}
                >
                  {t.label} {count !== null ? <span className="tv-tab__count">{count}</span> : null}
                </button>
              );
            })}
          </div>

          {tab === 'skills' && !skillChecks && skillCount > 0 ? <SecurityChecksOff /> : null}
          {tab === 'skills' ? (
            <section
              id="panel-skills"
              role="tabpanel"
              aria-labelledby="tab-skills"
              className="tv-skills__section"
            >
              {agent?.usageNote ? <p className="tv-skills__note tv-muted">{agent.usageNote}</p> : null}
              {!agent ? (
                <p className="tv-muted">{label} loads no skills from its home directory.</p>
              ) : (
                <>
                  {projectSkillCount > 0 ? (
                    <div className="tv-ext__heading">
                      <h2 className="tv-skills__section-title">Home directory</h2>
                      {homeSkillCount > 0 ? (
                        <span className="tv-muted">
                          {plural(homeSkillCount, 'skill')} · loaded in every project
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  {homeSkillCount > 0 ? (
                    <SkillsTable
                      agent={agent}
                      rows={agent.skills}
                      securityChecks={skillChecks}
                      sort={sort}
                      onSort={onSort}
                    />
                  ) : (
                    <p className="tv-muted">No skills installed in this agent&rsquo;s home directory.</p>
                  )}
                </>
              )}

              {agent && projectSkillCount > 0 ? (
                <section className="tv-skills__section">
                  <div className="tv-ext__heading">
                    <h2 className="tv-skills__section-title">Projects</h2>
                    <span className="tv-muted">
                      {plural(projectSkillCount, 'skill')} in {plural(agent.projects.length, 'project')}
                    </span>
                  </div>
                  <p className="tv-skills__note tv-muted">
                    Skills kept inside a repository, found in the projects indexed on this machine. Each loads
                    only in its own project, and its uses count that project&rsquo;s sessions alone. The agent
                    may still ask for trust before it loads them.
                  </p>
                  {agent.projects.map(({ project, skills }) => (
                    <div key={project.id} className="tv-ext__project">
                      <div className="tv-ext__heading">
                        <h3 className="tv-ext__project-name">
                          <ProjectLink project={project} />
                        </h3>
                        <span className="tv-mono tv-muted tv-ext__project-cwd">{project.cwd}</span>
                        <span className="tv-muted">· {plural(skills.length, 'skill')}</span>
                      </div>
                      <SkillsTable
                        agent={agent}
                        rows={skills}
                        project={project}
                        securityChecks={skillChecks}
                        sort={sort}
                        onSort={onSort}
                      />
                    </div>
                  ))}
                </section>
              ) : null}

              {agent && agent.unlocated.length > 0 ? (
                <section className="tv-skills__section">
                  <h2 className="tv-skills__section-title">Used but not found</h2>
                  <p className="tv-skills__note tv-muted">
                    Loaded in transcripts, but in neither the home directory nor the project that used it:
                    removed since, or used on another machine.
                  </p>
                  <div className="tv-skills__scroll">
                    <table className="tv-skills__table">
                      <thead>
                        <tr>
                          <th>Skill</th>
                          <th className="tv-skills__num">Calls</th>
                          <th className="tv-skills__num">Sessions</th>
                          <th className="tv-skills__num">Last used</th>
                        </tr>
                      </thead>
                      <tbody>
                        {agent.unlocated.map((u) => (
                          <tr key={u.name} className="tv-skills__row">
                            <td>
                              <span className="tv-skills__name">{u.name}</span>
                            </td>
                            <td className="tv-skills__num">{formatCount(u.usage.calls)}</td>
                            <td className="tv-skills__num">{formatCount(u.usage.sessions)}</td>
                            <td className="tv-skills__num">
                              {u.usage.lastUsedAt ? (
                                <span title={formatDateTime(u.usage.lastUsedAt)}>
                                  {formatDate(u.usage.lastUsedAt)}
                                </span>
                              ) : (
                                <span className="tv-muted">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ) : null}
            </section>
          ) : null}

          {tab === 'subagents' ? (
            subAgent ? (
              <SubagentsPanel agent={subAgent} label={label} rows={subagents} sort={sort} onSort={onSort} />
            ) : (
              <ExtPanel id="subagents" noun="subagents" label={label} items={null}>
                {() => null}
              </ExtPanel>
            )
          ) : null}
          {tab === 'mcp' ? (
            <>
              {!securityChecks && mcpServers && mcpServers.length > 0 ? <SecurityChecksOff /> : null}
              <ExtPanel id="mcp" noun="MCP servers" label={label} items={mcpServers}>
                {(rows) => <McpTable rows={rows} securityChecks={securityChecks} />}
              </ExtPanel>
              {mcpServers?.some((m) => m.scope === 'project') ? (
                <p className="tv-skills__note tv-ext__footnote tv-muted">
                  Project servers come from two places: the agent&rsquo;s own per-project config in the home
                  directory, and a config file kept in the repository. Both are read for the projects indexed on
                  this machine.
                </p>
              ) : null}
            </>
          ) : null}
          {tab === 'hooks' ? (
            <ExtPanel id="hooks" noun="hooks" label={label} items={hooks}>
              {(rows) => <HooksTable rows={rows} />}
            </ExtPanel>
          ) : null}
          {tab === 'plugins' ? (
            <ExtPanel id="plugins" noun="plugins" label={label} items={plugins}>
              {(rows) => <PluginsTable rows={rows} />}
            </ExtPanel>
          ) : null}
        </>
      )}
    </section>
  );
}

type Tab = 'skills' | 'subagents' | 'mcp' | 'hooks' | 'plugins';

const TABS: { id: Tab; label: string }[] = [
  { id: 'skills', label: 'Skills' },
  { id: 'subagents', label: 'Subagents' },
  { id: 'mcp', label: 'MCP servers' },
  { id: 'hooks', label: 'Hooks' },
  { id: 'plugins', label: 'Plugins' },
];

function parseTab(raw: string | null): Tab {
  return TABS.find((t) => t.id === raw)?.id ?? 'skills';
}

function ExtPanel<T>({
  id,
  noun,
  label,
  items,
  children,
}: {
  id: Tab;
  noun: string;
  label: string;
  items: T[] | null;
  children: (rows: T[]) => ReactNode;
}) {
  return (
    <section id={`panel-${id}`} role="tabpanel" aria-labelledby={`tab-${id}`} className="tv-skills__section">
      {items === null ? (
        <p className="tv-muted">
          {label} doesn&rsquo;t support {noun}.
        </p>
      ) : items.length === 0 ? (
        <p className="tv-muted">
          None configured in {label}&rsquo;s global config or in the projects indexed here.
        </p>
      ) : (
        <div className="tv-skills__scroll">{children(items)}</div>
      )}
    </section>
  );
}
