import { useMemo } from 'react';
import { Link } from 'react-router';
import type {
  AgentSkills,
  AgentSubagents,
  ExtensionScope,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  InstalledSkill,
  InstalledSubagent,
  ProjectRef,
} from '@claudescope/shared';
import { formatCount } from '../../components';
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
  McpLaunchCell,
  McpNameCell,
  McpSourceCell,
  ModelCell,
  PluginContentsCell,
  PluginNameCell,
  PluginStatusCell,
  SkillCheckCell,
  SkillNameCell,
  SourceCell,
  UsesCell,
} from './cells.js';
import { SortHeader, sortRows, type SortKey, type SortState } from './sorting.js';

export interface SubagentRow extends InstalledSubagent {
  project?: ProjectRef;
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

export function ProjectLink({ project }: { project: ProjectRef }) {
  return <Link to={`/projects/${encodeURIComponent(project.id)}/extensions`}>{project.displayName}</Link>;
}

export function SkillsTable({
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
          project ? 'tv-ext__project-skills' : 'tv-ext__home-skills',
          securityChecks ? 'tv-ext__checked' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <thead>
          <tr>
            <SortHeader label="Skill" sortKey="name" sort={sort} onSort={onSort} />
            <th>Loaded by</th>
            {project ? null : <th>Origin</th>}
            <th>{project ? 'Location in project' : 'Location'}</th>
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
              <AgentsCell connectorIds={s.visibleTo} />
              {project ? null : (
                <td>
                  <OriginChip skill={s} />
                </td>
              )}
              <LocationCell skill={s} project={project} />
              {securityChecks ? <SkillCheckCell skill={s} /> : null}
              <UsesCell
                usage={s.usage}
                usageSignal={agent.usageSignal && !s.usageUnknown}
                naTitle={s.usageUnknown ? 'Transcripts record a load only from a skills/ folder.' : naTitle}
              />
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

export function SubagentsPanel({
  agent,
  label,
  rows,
  sort,
  onSort,
}: {
  agent: AgentSubagents;
  label: string;
  rows: SubagentRow[];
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
                <th>Loaded by</th>
                <th>Scope</th>
                <th>Model</th>
                <th>Location</th>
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
                  <SkillNameCell skill={s} />
                  <AgentsCell connectorIds={s.visibleTo} />
                  <td className="tv-ext__scope">
                    <OriginChip skill={s} />
                    {s.project ? (
                      <>
                        {' '}
                        <ProjectLink project={s.project} />
                      </>
                    ) : null}
                  </td>
                  <ModelCell model={s.model} />
                  <LocationCell skill={s} project={s.project} />
                  <UsesCell usage={s.usage} usageSignal={agent.usageSignal} naTitle={naTitle} />
                  <td className="tv-skills__num">
                    <LastUsed iso={s.usage?.lastUsedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="tv-muted">
          No subagents defined in {label}&rsquo;s home directory or in the projects indexed here.
        </p>
      )}

      {agent.unlocated.length > 0 ? (
        <section className="tv-skills__section">
          <h2 className="tv-skills__section-title">Used but not defined</h2>
          <p className="tv-skills__note tv-muted">
            Spawned in transcripts, but defined in neither the home directory nor the project that used them:
            built-in agents, definitions removed since, or ones used on another machine.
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

function ScopeCell({
  scope,
  project,
  projectRef,
  plugin,
}: {
  scope: ExtensionScope;
  project?: string;
  projectRef?: ProjectRef;
  plugin?: { name: string };
}) {
  return (
    <td className="tv-ext__scope">
      <span className="tv-chip tv-ext__chip" title={project ?? projectRef?.cwd}>
        {scope === 'plugin' ? `plugin: ${plugin?.name ?? '?'}` : scope}
      </span>
      {projectRef ? (
        <>
          {' '}
          <ProjectLink project={projectRef} />
        </>
      ) : null}
    </td>
  );
}

export function McpTable({ rows, securityChecks }: { rows: InstalledMcpServer[]; securityChecks: boolean }) {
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
            <ScopeCell scope={m.scope} project={m.project} projectRef={m.projectRef} plugin={m.plugin} />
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

export function HooksTable({ rows }: { rows: InstalledHook[] }) {
  return (
    <table className="tv-skills__table">
      <thead>
        <tr>
          <th>Event</th>
          <th>Scope</th>
          <th>Matcher</th>
          <th>Type</th>
          <th>Handler</th>
          <th>Timeout</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((h, i) => (
          <tr key={`${h.sourcePath}:${h.event}:${h.matcher ?? ''}:${i}`} className="tv-skills__row">
            <HookEventCell hook={h} />
            <ScopeCell scope={h.scope} projectRef={h.projectRef} plugin={h.plugin} />
            <HookMatcherCell hook={h} />
            <td>{h.type}</td>
            <HookHandlerCell hook={h} />
            <HookTimeoutCell hook={h} />
            <SourceCell item={h} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PluginsTable({ rows }: { rows: InstalledPlugin[] }) {
  return (
    <table className="tv-skills__table">
      <thead>
        <tr>
          <th>Plugin</th>
          <th>Scope</th>
          <th>Kind</th>
          <th>Contents</th>
          <th>Status</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p, i) => (
          <tr key={`${p.sourcePath}:${p.name}:${i}`} className="tv-skills__row">
            <PluginNameCell plugin={p} />
            <ScopeCell scope={p.projectRef ? 'project' : (p.scope ?? 'user')} projectRef={p.projectRef} />
            <td>{p.kind}</td>
            <PluginContentsCell plugin={p} />
            <PluginStatusCell plugin={p} />
            <SourceCell item={p} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}
