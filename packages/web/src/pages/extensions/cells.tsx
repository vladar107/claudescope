import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type {
  ExtensionCheck,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  InstalledSkill,
  InstalledSubagent,
  ProjectRef,
  SkillAudit,
  SkillUsage,
  UncheckableReason,
} from '@claudescope/shared';
import { AgentBadge, formatCount } from '../../components';
import { formatDate, formatDateTime } from '../browse/format.js';

export function plural(n: number, one: string): string {
  return `${formatCount(n)} ${n === 1 ? one : `${one}s`}`;
}

function isInProject(path: string, project: ProjectRef): boolean {
  const boundary = path[project.cwd.length];
  return path.startsWith(project.cwd) && (boundary === '/' || boundary === '\\');
}

function pathInProject(path: string, project: ProjectRef): string {
  return isInProject(path, project) ? path.slice(project.cwd.length + 1) : path;
}

export function SkillNameCell({ skill }: { skill: Pick<InstalledSkill, 'name' | 'description'> }) {
  return (
    <td className="tv-skills__skill">
      <span className="tv-skills__name">{skill.name}</span>
      {skill.description ? <span className="tv-skills__desc tv-muted">{skill.description}</span> : null}
    </td>
  );
}

export function LocationCell({
  skill,
  project,
}: {
  skill: Pick<InstalledSkill, 'sourcePath' | 'realPath'>;
  project?: ProjectRef;
}) {
  const shown = (path: string) => (project ? pathInProject(path, project) : path);
  return (
    <td className="tv-skills__loc">
      <span className="tv-mono" title={skill.sourcePath}>
        {shown(skill.sourcePath)}
      </span>
      {skill.realPath ? (
        <span className="tv-mono tv-skills__real tv-muted" title={`Symlink target: ${skill.realPath}`}>
          → {shown(skill.realPath)}
        </span>
      ) : null}
    </td>
  );
}

export function AgentsCell({ connectorIds }: { connectorIds: string[] }) {
  return (
    <td className="tv-skills__visible">
      {connectorIds.length > 0 ? (
        connectorIds.map((id) => <AgentBadge key={id} connectorId={id} />)
      ) : (
        <span className="tv-muted">—</span>
      )}
    </td>
  );
}

export function UsesCell({
  usage,
  usageSignal,
  naTitle,
}: {
  usage?: SkillUsage;
  usageSignal: boolean;
  naTitle: string;
}) {
  return (
    <td className="tv-skills__num">
      {!usageSignal ? (
        <span className="tv-skills__na" title={naTitle}>
          n/a
        </span>
      ) : usage ? (
        <>
          {formatCount(usage.calls)} <span className="tv-muted">· {plural(usage.sessions, 'session')}</span>
        </>
      ) : (
        <span className="tv-muted">never</span>
      )}
    </td>
  );
}

export function LastUsed({ iso }: { iso?: string }) {
  if (!iso) return <span className="tv-muted">—</span>;
  return <span title={formatDateTime(iso)}>{formatDate(iso)}</span>;
}

export const DISABLED_CHIP = (
  <span className="tv-chip tv-ext__chip" title="Disabled in the agent's config">
    disabled
  </span>
);

export function Clip({ text }: { text: string }) {
  return (
    <span className="tv-mono tv-ext__clip" title={text}>
      {text}
    </span>
  );
}

export function ModelCell({ model }: { model: InstalledSubagent['model'] }) {
  return <td>{model ? <span className="tv-mono">{model}</span> : <span className="tv-muted">—</span>}</td>;
}

export function HookEventCell({ hook }: { hook: InstalledHook }) {
  return (
    <td className="tv-ext__name-cell">
      <span className="tv-skills__name">{hook.event}</span>
      {hook.enabled === false ? DISABLED_CHIP : null}
    </td>
  );
}

export function HookMatcherCell({ hook }: { hook: InstalledHook }) {
  return (
    <td>
      {hook.matcher ? <span className="tv-mono">{hook.matcher}</span> : <span className="tv-muted">—</span>}
    </td>
  );
}

export function HookHandlerCell({ hook }: { hook: InstalledHook }) {
  const handler = hook.command ?? hook.url;
  return <td>{handler ? <Clip text={handler} /> : <span className="tv-muted">—</span>}</td>;
}

export function HookTimeoutCell({ hook }: { hook: InstalledHook }) {
  return <td>{hook.timeoutSec != null ? `${hook.timeoutSec} s` : <span className="tv-muted">—</span>}</td>;
}

export function PluginNameCell({ plugin }: { plugin: InstalledPlugin }) {
  return (
    <td className="tv-skills__skill">
      <span className="tv-skills__name">
        {plugin.name}
        {plugin.marketplace ? <span className="tv-muted">@{plugin.marketplace}</span> : null}
        {plugin.version ? <span className="tv-muted"> v{plugin.version}</span> : null}
      </span>
      {plugin.description ? <span className="tv-skills__desc tv-muted">{plugin.description}</span> : null}
    </td>
  );
}

export function PluginContentsCell({ plugin }: { plugin: InstalledPlugin }) {
  const { skills = 0, mcpServers = 0, hooks = 0 } = plugin.contents ?? {};
  const parts = [
    skills > 0 ? plural(skills, 'skill') : null,
    mcpServers > 0 ? plural(mcpServers, 'MCP server') : null,
    hooks > 0 ? plural(hooks, 'hook') : null,
  ].filter(Boolean);
  return <td>{parts.length > 0 ? parts.join(' · ') : <span className="tv-muted">—</span>}</td>;
}

export function PluginStatusCell({ plugin }: { plugin: InstalledPlugin }) {
  if (!plugin.projectRef) {
    return <td>{plugin.enabled === false ? DISABLED_CHIP : <span className="tv-muted">—</span>}</td>;
  }
  return (
    <td>
      {plugin.enabled === undefined ? (
        <span className="tv-muted">—</span>
      ) : (
        `${plugin.enabled ? 'enabled' : 'disabled'} for this project`
      )}
      {plugin.installed === false ? (
        <span className="tv-ext__sub">not installed for this project</span>
      ) : null}
    </td>
  );
}

export function SourceCell({ item }: { item: InstalledHook | InstalledPlugin }) {
  const { sourcePath, projectRef, uncommitted } = item;
  return (
    <td className="tv-skills__loc">
      <span className="tv-mono tv-muted" title={sourcePath}>
        {projectRef ? pathInProject(sourcePath, projectRef) : sourcePath}
      </span>
      {uncommitted ? (
        <span className="tv-muted" title="A machine-local settings file, which the agent keeps out of git">
          not committed
        </span>
      ) : null}
    </td>
  );
}

export function mcpLaunch(m: InstalledMcpServer): string {
  return m.url ?? [m.command, ...(m.args ?? [])].filter(Boolean).join(' ');
}

export function mcpKeys(m: InstalledMcpServer): string[] {
  return [
    ...(m.envKeys ?? []).map((k) => `env: ${k}`),
    ...(m.headerKeys ?? []).map((k) => `header: ${k}`),
  ];
}

export function McpNameCell({ server }: { server: InstalledMcpServer }) {
  return (
    <td className="tv-ext__name-cell">
      <span className="tv-skills__name">{server.name}</span>
      {server.enabled === false ? DISABLED_CHIP : null}
    </td>
  );
}

export function McpLaunchCell({ server }: { server: InstalledMcpServer }) {
  const launch = mcpLaunch(server);
  return <td>{launch ? <Clip text={launch} /> : <span className="tv-muted">—</span>}</td>;
}

const UNCHECKABLE_TEXT: Record<UncheckableReason, string> = {
  remote: 'remote server',
  'no-registry': 'no registry source',
  'custom-registry': 'custom registry',
  unrecognized: 'launch line not understood',
  'no-source': 'not installed from a registry',
  'unsupported-source': 'source is not on GitHub',
  'private-source': 'private repository',
  'no-audit': 'no audit on skills.sh',
};

function CheckSub({ url, title, children }: { url?: string; title?: string; children: ReactNode }) {
  return (
    <span className="tv-ext__sub" title={title}>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      ) : (
        children
      )}
    </span>
  );
}

function CheckVerdict({ check }: { check: ExtensionCheck }) {
  switch (check.state) {
    case 'flagged':
      return (
        <>
          <span className="tv-chip tv-ext__verdict--bad">
            {check.match === 'package'
              ? check.package?.version
                ? 'malware in another version'
                : 'malicious versions exist'
              : 'malicious'}
          </span>
          {check.advisories?.map((a) => (
            <span key={a.id} className="tv-ext__sub">
              <a href={a.url} target="_blank" rel="noreferrer noopener" title={a.summary}>
                OSV · {a.id}
              </a>
            </span>
          ))}
        </>
      );
    case 'clear':
      return (
        <>
          no known malware
          <span className="tv-ext__sub">
            {check.package?.version ? '' : 'any version · '}OSV · checked {formatDate(check.checkedAt)}
          </span>
        </>
      );
    case 'pending':
      return <span className="tv-muted">not checked yet</span>;
    case 'uncheckable':
      return (
        <>
          <span className="tv-muted">not checkable</span>
          {check.reason ? <CheckSub url={check.url}>{UNCHECKABLE_TEXT[check.reason]}</CheckSub> : null}
        </>
      );
  }
}

export function McpCheckCell({ server }: { server: InstalledMcpServer }) {
  const { check } = server;
  const pkg = check?.package;
  return (
    <td title={pkg ? (pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name) : undefined}>
      {check ? <CheckVerdict check={check} /> : <span className="tv-muted">—</span>}
    </td>
  );
}

function auditLine(a: SkillAudit): string {
  const risk = a.riskLevel ? ` (${a.riskLevel.toLowerCase()})` : '';
  return `${a.provider}: ${a.status}${risk}${a.summary ? ` — ${a.summary}` : ''}`;
}

// With no audit date from any provider, the date is when this app asked, and it says so.
function auditDate(check: ExtensionCheck, audits: SkillAudit[]): string {
  const dates = audits.map((a) => a.auditedAt).filter((d): d is string => !!d);
  const newest = dates.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  return newest ? `audited ${formatDate(newest)}` : `checked ${formatDate(check.checkedAt)}`;
}

function SkillVerdict({ check }: { check: ExtensionCheck }) {
  if (check.state !== 'flagged' && check.state !== 'clear') return <CheckVerdict check={check} />;
  const audits = check.audits ?? [];
  const details = audits.map(auditLine).join('\n') || undefined;
  const total = plural(audits.length, 'provider');
  const audited = <span className="tv-ext__audited">{auditDate(check, audits)}</span>;
  if (check.state === 'clear') {
    return (
      <>
        <span title={details}>no provider flagged it</span>
        <CheckSub url={check.url} title={details}>
          {total} · {audited}
        </CheckSub>
      </>
    );
  }
  const flaggedBy = audits.filter((a) => a.status !== 'pass').map((a) => a.provider);
  const notPassing = audits.filter((a) => a.status !== 'pass').length;
  return (
    <>
      <span
        className={`tv-chip ${check.severity === 'warn' ? 'tv-ext__verdict--warn' : 'tv-ext__verdict--bad'}`}
        title={details}
      >
        flagged by {flaggedBy.join(', ')}
      </span>
      <CheckSub url={check.url} title={details}>
        {formatCount(notPassing)} of {total} · {audited}
      </CheckSub>
    </>
  );
}

export function SkillCheckCell({ skill }: { skill: InstalledSkill }) {
  const { check } = skill;
  return (
    <td className="tv-ext__check" title={check?.skill ? `${check.skill.source}/${check.skill.slug}` : undefined}>
      {check ? <SkillVerdict check={check} /> : <span className="tv-muted">—</span>}
      {check?.skill ? <span className="tv-ext__sub tv-mono">{check.skill.source}</span> : null}
    </td>
  );
}

export function SecurityChecksOff() {
  return (
    <div className="tv-ext__banner">
      <span>Security checks are off. Known-malicious packages and skills are not marked.</span>
      <Link to="/settings#security" className="tv-btn tv-btn--primary tv-btn--sm">
        Turn on in Settings
      </Link>
    </div>
  );
}

export function McpKeysCell({ server }: { server: InstalledMcpServer }) {
  const keys = mcpKeys(server);
  return (
    <td className="tv-ext__chips">
      {keys.length > 0 ? (
        keys.map((k) => (
          <span key={k} className="tv-chip tv-ext__chip tv-mono">
            {k}
          </span>
        ))
      ) : (
        <span className="tv-muted">—</span>
      )}
    </td>
  );
}

export function McpSourceCell({ server }: { server: InstalledMcpServer }) {
  const { scope, projectRef, sourcePath } = server;
  // When the project is the home directory itself, the agent's own config also sits under its path.
  const repo =
    projectRef && projectRef.cwd !== '~' && isInProject(sourcePath, projectRef) ? projectRef : null;
  return (
    <td className="tv-skills__loc">
      <span className="tv-mono tv-muted" title={sourcePath}>
        {repo ? pathInProject(sourcePath, repo) : sourcePath}
      </span>
      {repo || scope === 'project' ? (
        <span className="tv-muted">{repo ? 'in the repository' : 'local to this project'}</span>
      ) : null}
    </td>
  );
}
