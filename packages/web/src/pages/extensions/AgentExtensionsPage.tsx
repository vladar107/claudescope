import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  AgentExtensions,
  AgentSkills,
  AgentSubagents,
  ExtensionsResponse,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  InstalledSkill,
  InstalledSubagent,
  ProjectRef,
  SkillUsage,
  SkillsResponse,
  SubagentsResponse,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { AgentBadge, agentLabel, ErrorBox, formatCount, Spinner } from '../../components';
import { formatDate, formatDateTime } from '../browse/format.js';
import { isBenignError } from '../memory/shared.js';
import {
  AgentsCell,
  Clip,
  DISABLED_CHIP,
  LastUsed,
  LocationCell,
  McpCheckCell,
  McpKeysCell,
  McpLaunchCell,
  McpNameCell,
  McpSourceCell,
  plural,
  SecurityChecksOff,
  SkillCheckCell,
  SkillNameCell,
  UsesCell,
} from './cells.js';
import { usePendingChecks } from './usePendingChecks.js';
import './extensions.css';

type SortKey = 'name' | 'uses' | 'lastUsed';

interface SortState {
  key: SortKey;
  dir: 'asc' | 'desc';
}

interface UsageRow {
  name: string;
  usage?: SkillUsage;
}

function sortValue(s: UsageRow, key: SortKey): number {
  if (key === 'uses') return s.usage?.calls ?? -1;
  const iso = s.usage?.lastUsedAt;
  if (!iso) return -1;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? -1 : ms;
}

function sortRows<T extends UsageRow>(items: T[], sort: SortState): T[] {
  const rows = [...items];
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  if (sort.key === 'name') {
    rows.sort((a, b) => (sort.dir === 'asc' ? byName(a, b) : byName(b, a)));
    return rows;
  }
  rows.sort((a, b) => {
    const delta = sortValue(a, sort.key) - sortValue(b, sort.key);
    if (delta !== 0) return sort.dir === 'asc' ? delta : -delta;
    return byName(a, b);
  });
  return rows;
}

export function AgentExtensionsPage() {
  const { connectorId = '' } = useParams<{ connectorId: string }>();

  const [data, setData] = useState<SkillsResponse | null>(null);
  const [subData, setSubData] = useState<SubagentsResponse | null>(null);
  const [extData, setExtData] = useState<ExtensionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [sort, setSort] = useState<SortState>({ key: 'name', dir: 'asc' });

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([
      api.skills(controller.signal),
      api.subagents(controller.signal),
      api.extensions(controller.signal),
    ])
      .then(([res, subs, ext]) => {
        setData(res);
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

  const subagents = useMemo(() => sortRows(subAgent?.subagents ?? [], sort), [subAgent, sort]);

  const onSort = (key: SortKey) =>
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'name' ? 'asc' : 'desc' },
    );

  const mcpServers = ext?.mcpServers ?? null;
  const securityChecks = extData?.securityChecks ?? false;
  usePendingChecks(mcpServers ?? [], api.extensions, setExtData);
  const skillChecks = data?.securityChecks ?? false;
  const allSkills = useMemo(
    () => (agent ? [...agent.skills, ...agent.projects.flatMap((p) => p.skills)] : []),
    [agent],
  );
  usePendingChecks(allSkills, api.skills, setData);
  const hooks = ext?.hooks ?? null;
  const plugins = ext?.plugins ?? null;
  const homeSkillCount = agent?.skills.length ?? 0;
  const projectSkillCount = agent?.projects.reduce((n, p) => n + p.skills.length, 0) ?? 0;
  const skillCount = homeSkillCount + projectSkillCount;
  const subagentCount = subAgent?.subagents.length ?? 0;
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
          onRetry={() => setReloadKey((k) => k + 1)}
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

function OriginChip({ skill }: { skill: Pick<InstalledSkill, 'origin' | 'plugin'> }) {
  if (skill.origin === 'plugin' && skill.plugin) {
    const { name, marketplace, version } = skill.plugin;
    const detail = [marketplace, version ? `v${version}` : undefined].filter(Boolean).join(' · ');
    return (
      <span
        className="tv-chip tv-skills__origin"
        title={detail ? `Plugin ${name} — ${detail}` : `Plugin ${name}`}
      >
        {name}
      </span>
    );
  }
  return <span className="tv-chip tv-skills__origin">{skill.origin}</span>;
}

function ProjectLink({ project }: { project: ProjectRef }) {
  return <Link to={`/projects/${encodeURIComponent(project.id)}/extensions`}>{project.displayName}</Link>;
}

function SkillsTable({
  agent,
  rows,
  project,
  securityChecks,
  sort,
  onSort,
}: {
  agent: AgentSkills;
  rows: InstalledSkill[];
  project?: ProjectRef;
  securityChecks: boolean;
  sort: SortState;
  onSort: (key: SortKey) => void;
}) {
  const sorted = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const naTitle = agent.usageNote ?? "This agent's format records no skill invocation";
  return (
    <div className="tv-skills__scroll">
      <table
        className={[
          'tv-skills__table',
          project ? 'tv-ext__project-skills' : '',
          securityChecks ? 'tv-ext__checked' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <thead>
          <tr>
            <SortHeader label="Skill" sortKey="name" sort={sort} onSort={onSort} />
            {project ? null : <th>Origin</th>}
            <th>{project ? 'Location in project' : 'Location'}</th>
            <th>Visible to</th>
            {securityChecks ? <th>Check</th> : null}
            <SortHeader label="Uses" sortKey="uses" sort={sort} onSort={onSort} className="tv-skills__num" />
            <SortHeader
              label="Last used"
              sortKey="lastUsed"
              sort={sort}
              onSort={onSort}
              className="tv-skills__num"
            />
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => (
            <tr key={`${s.sourcePath}:${s.name}`} className="tv-skills__row">
              <SkillNameCell skill={s} />
              {project ? null : (
                <td>
                  <OriginChip skill={s} />
                </td>
              )}
              <LocationCell skill={s} project={project} />
              <AgentsCell connectorIds={s.visibleTo} />
              {securityChecks ? <SkillCheckCell skill={s} /> : null}
              <UsesCell usage={s.usage} usageSignal={agent.usageSignal} naTitle={naTitle} />
              <td className="tv-skills__num">
                <LastUsed iso={s.usage?.lastUsedAt} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className,
}: {
  label: string;
  sortKey: SortKey;
  sort: SortState;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = sort.key === sortKey;
  return (
    <th className={className} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={active ? 'tv-skills__sort is-active' : 'tv-skills__sort'}
        aria-pressed={active}
        onClick={() => onSort(sortKey)}
      >
        {label}
        {active ? (
          <span className="tv-skills__car" aria-hidden="true">
            {sort.dir === 'asc' ? '↑' : '↓'}
          </span>
        ) : null}
      </button>
    </th>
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
        <p className="tv-muted">None configured in {label}&rsquo;s global config.</p>
      ) : (
        <div className="tv-skills__scroll">{children(items)}</div>
      )}
    </section>
  );
}

function SubagentsPanel({
  agent,
  label,
  rows,
  sort,
  onSort,
}: {
  agent: AgentSubagents;
  label: string;
  rows: InstalledSubagent[];
  sort: SortState;
  onSort: (key: SortKey) => void;
}) {
  const naTitle = agent.usageNote ?? "This agent's format records no subagent spawn";
  return (
    <section
      id="panel-subagents"
      role="tabpanel"
      aria-labelledby="tab-subagents"
      className="tv-skills__section"
    >
      {agent.usageNote ? <p className="tv-skills__note tv-muted">{agent.usageNote}</p> : null}
      {rows.length > 0 ? (
        <div className="tv-skills__scroll">
          <table className="tv-skills__table">
            <thead>
              <tr>
                <SortHeader label="Subagent" sortKey="name" sort={sort} onSort={onSort} />
                <th>Origin</th>
                <th>Model</th>
                <th>Location</th>
                <th>Visible to</th>
                <SortHeader
                  label="Uses"
                  sortKey="uses"
                  sort={sort}
                  onSort={onSort}
                  className="tv-skills__num"
                />
                <SortHeader
                  label="Last used"
                  sortKey="lastUsed"
                  sort={sort}
                  onSort={onSort}
                  className="tv-skills__num"
                />
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={`${s.sourcePath}:${s.name}`} className="tv-skills__row">
                  <td className="tv-skills__skill">
                    <span className="tv-skills__name">{s.name}</span>
                    {s.description ? <span className="tv-skills__desc tv-muted">{s.description}</span> : null}
                  </td>
                  <td>
                    <OriginChip skill={s} />
                  </td>
                  <td>
                    {s.model ? (
                      <span className="tv-mono">{s.model}</span>
                    ) : (
                      <span className="tv-muted">—</span>
                    )}
                  </td>
                  <td className="tv-skills__loc">
                    <span className="tv-mono" title={s.sourcePath}>
                      {s.sourcePath}
                    </span>
                    {s.realPath ? (
                      <span
                        className="tv-mono tv-skills__real tv-muted"
                        title={`Symlink target: ${s.realPath}`}
                      >
                        → {s.realPath}
                      </span>
                    ) : null}
                  </td>
                  <td className="tv-skills__visible">
                    {s.visibleTo.length > 0 ? (
                      s.visibleTo.map((id) => <AgentBadge key={id} connectorId={id} />)
                    ) : (
                      <span className="tv-muted">—</span>
                    )}
                  </td>
                  <td className="tv-skills__num">
                    {!agent.usageSignal ? (
                      <span className="tv-skills__na" title={naTitle}>
                        n/a
                      </span>
                    ) : s.usage ? (
                      <>
                        {formatCount(s.usage.calls)}{' '}
                        <span className="tv-muted">
                          · {formatCount(s.usage.sessions)} session{s.usage.sessions === 1 ? '' : 's'}
                        </span>
                      </>
                    ) : (
                      <span className="tv-muted">never</span>
                    )}
                  </td>
                  <td className="tv-skills__num">
                    <LastUsed iso={s.usage?.lastUsedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="tv-muted">No subagents defined in {label}&rsquo;s home directory.</p>
      )}

      {agent.unlocated.length > 0 ? (
        <section className="tv-skills__section">
          <h2 className="tv-skills__section-title">Used but not defined globally</h2>
          <p className="tv-skills__note tv-muted">
            Built-in agents, project-level definitions, or definitions removed since.
          </p>
          <div className="tv-skills__scroll">
            <table className="tv-skills__table">
              <thead>
                <tr>
                  <th>Subagent</th>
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
                      <LastUsed iso={u.usage.lastUsedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </section>
  );
}

function ScopeChip({
  scope,
  project,
  plugin,
}: {
  scope: string;
  project?: string;
  plugin?: { name: string };
}) {
  if (scope === 'project') {
    return (
      <span className="tv-chip tv-ext__chip" title={project}>
        project
      </span>
    );
  }
  if (scope === 'plugin') {
    return <span className="tv-chip tv-ext__chip">plugin: {plugin?.name ?? '?'}</span>;
  }
  return null;
}

function McpTable({ rows, securityChecks }: { rows: InstalledMcpServer[]; securityChecks: boolean }) {
  return (
    <table className={securityChecks ? 'tv-skills__table tv-ext__checked' : 'tv-skills__table'}>
      <thead>
        <tr>
          <th>Name</th>
          <th>Scope</th>
          <th>Transport</th>
          <th>Launch</th>
          {securityChecks ? <th>Check</th> : null}
          <th>Env / headers</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((m, i) => (
          <tr
            key={`${m.sourcePath}:${m.scope}:${m.project ?? ''}:${m.name}:${i}`}
            className="tv-skills__row"
          >
            <McpNameCell server={m} />
            <td className="tv-ext__scope">
              {m.scope === 'user' ? (
                <span className="tv-chip">user</span>
              ) : (
                <ScopeChip scope={m.scope} project={m.project} plugin={m.plugin} />
              )}
              {m.scope === 'project' && m.projectRef ? (
                <>
                  {' '}
                  <ProjectLink project={m.projectRef} />
                </>
              ) : null}
            </td>
            <td>{m.transport}</td>
            <McpLaunchCell server={m} />
            {securityChecks ? <McpCheckCell server={m} /> : null}
            <McpKeysCell server={m} />
            <McpSourceCell server={m} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function HooksTable({ rows }: { rows: InstalledHook[] }) {
  return (
    <table className="tv-skills__table">
      <thead>
        <tr>
          <th>Event</th>
          <th>Matcher</th>
          <th>Type</th>
          <th>Handler</th>
          <th>Timeout</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((h, i) => {
          const handler = h.command ?? h.url;
          return (
            <tr key={`${h.sourcePath}:${h.event}:${h.matcher ?? ''}:${i}`} className="tv-skills__row">
              <td>
                <span className="tv-skills__name">{h.event}</span>
              </td>
              <td>
                {h.matcher ? (
                  <span className="tv-mono">{h.matcher}</span>
                ) : (
                  <span className="tv-muted">—</span>
                )}
              </td>
              <td>{h.type}</td>
              <td>{handler ? <Clip text={handler} /> : <span className="tv-muted">—</span>}</td>
              <td>{h.timeoutSec != null ? `${h.timeoutSec} s` : <span className="tv-muted">—</span>}</td>
              <td className="tv-skills__loc">
                {h.enabled === false ? DISABLED_CHIP : null}
                <ScopeChip scope={h.scope} plugin={h.plugin} />
                <span className="tv-mono tv-muted" title={h.sourcePath}>
                  {h.sourcePath}
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function contentsText(p: InstalledPlugin): string | null {
  if (p.kind !== 'bundle' || !p.contents) return null;
  const parts = [
    p.contents.skills > 0 ? `${p.contents.skills} skill${p.contents.skills === 1 ? '' : 's'}` : null,
    p.contents.mcpServers > 0
      ? `${p.contents.mcpServers} MCP server${p.contents.mcpServers === 1 ? '' : 's'}`
      : null,
    p.contents.hooks > 0 ? `${p.contents.hooks} hook${p.contents.hooks === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function PluginsTable({ rows }: { rows: InstalledPlugin[] }) {
  return (
    <table className="tv-skills__table">
      <thead>
        <tr>
          <th>Plugin</th>
          <th>Kind</th>
          <th>Contents</th>
          <th>Status</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p, i) => {
          const contents = contentsText(p);
          return (
            <tr key={`${p.sourcePath}:${p.name}:${i}`} className="tv-skills__row">
              <td className="tv-skills__skill">
                <span className="tv-skills__name">
                  {p.name}
                  {p.marketplace ? <span className="tv-muted">@{p.marketplace}</span> : null}
                  {p.version ? <span className="tv-muted"> v{p.version}</span> : null}
                </span>
                {p.description ? <span className="tv-skills__desc tv-muted">{p.description}</span> : null}
              </td>
              <td>{p.kind}</td>
              <td>{contents ?? <span className="tv-muted">—</span>}</td>
              <td>{p.enabled === false ? DISABLED_CHIP : <span className="tv-muted">—</span>}</td>
              <td className="tv-skills__loc">
                <span className="tv-mono tv-muted" title={p.sourcePath}>
                  {p.sourcePath}
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
