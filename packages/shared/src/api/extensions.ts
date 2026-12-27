export type SkillOrigin = 'user' | 'plugin' | 'shared' | 'system' | 'project';

export interface ProjectRef {
  id: string;
  cwd: string;
  displayName: string;
}

export interface SkillPlugin {
  name: string;
  marketplace?: string;
  version?: string;
  /** The marketplace's GitHub repository (`owner/repo`), when the agent records one. */
  repo?: string;
}

export interface SkillUsage {
  calls: number;
  sessions: number;
  lastUsedAt?: string;
}

export interface InstalledSkill {
  name: string;
  description?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  sourcePath: string;
  realPath?: string;
  updatedAt: string;
  visibleTo: string[];
  usage?: SkillUsage;
  /** Set when a missing `usage` does not mean "never used". */
  usageUnknown?: true;
  /** Absent while security checks are off. */
  check?: ExtensionCheck;
}

export interface UnlocatedSkill {
  name: string;
  usage: SkillUsage;
}

export interface AgentSkills {
  connectorId: string;
  label: string;
  usageSignal: boolean;
  usageNote?: string;
  skills: InstalledSkill[];
  projects: ProjectSkills[];
  unlocated: UnlocatedSkill[];
}

export interface ProjectSkills {
  project: ProjectRef;
  skills: InstalledSkill[];
}

export interface SkillsConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
  preview?: { name: string; description?: string };
}

export interface SkillsResponse {
  connectors: SkillsConnectorOverview[];
  agents: AgentSkills[];
  securityChecks: boolean;
}

export interface InstalledSubagent {
  name: string;
  description?: string;
  model?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  sourcePath: string;
  realPath?: string;
  updatedAt: string;
  visibleTo: string[];
  usage?: SkillUsage;
}

export interface UnlocatedSubagent {
  name: string;
  usage: SkillUsage;
}

export interface AgentSubagents {
  connectorId: string;
  label: string;
  usageSignal: boolean;
  usageNote?: string;
  subagents: InstalledSubagent[];
  projects: ProjectSubagents[];
  unlocated: UnlocatedSubagent[];
}

export interface ProjectSubagents {
  project: ProjectRef;
  subagents: InstalledSubagent[];
}

export interface SubagentsConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  usageSignal: boolean;
  installed: number;
  used: number;
  neverUsed: number;
  unlocated: number;
}

export interface SubagentsResponse {
  connectors: SubagentsConnectorOverview[];
  agents: AgentSubagents[];
}

export type ExtensionScope = 'user' | 'project' | 'plugin';

export type McpTransport = 'stdio' | 'http' | 'sse' | 'unknown';

export type PackageEcosystem = 'npm' | 'PyPI';

export interface CheckedPackage {
  ecosystem: PackageEcosystem;
  name: string;
  version?: string;
}

export interface CheckAdvisory {
  id: string;
  url: string;
  summary?: string;
}

export type ExtensionCheckState = 'flagged' | 'clear' | 'pending' | 'uncheckable';

export type UncheckableReason =
  | 'remote'
  | 'no-registry'
  | 'custom-registry'
  | 'unrecognized'
  | 'no-source'
  | 'unsupported-source'
  | 'private-source'
  | 'no-audit';

export type SkillAuditStatus = 'pass' | 'warn' | 'fail';

export interface SkillAudit {
  provider: string;
  status: SkillAuditStatus;
  riskLevel?: string;
  summary?: string;
  auditedAt?: string;
}

export interface CheckedSkill {
  source: string;
  slug: string;
}

/** A verdict from an outside source. `clear` means nobody has flagged it, never that it is safe. */
export interface ExtensionCheck {
  state: ExtensionCheckState;
  source?: 'osv' | 'skills.sh';
  package?: CheckedPackage;
  skill?: CheckedSkill;
  /** Every provider's verdict on the skill; `severity` is the worst of them when flagged. */
  audits?: SkillAudit[];
  severity?: 'fail' | 'warn';
  url?: string;
  advisories?: CheckAdvisory[];
  /** `version`: the pinned release is flagged. `package`: some release is, which one runs here is unknown or another. */
  match?: 'version' | 'package';
  checkedAt?: string;
  reason?: UncheckableReason;
}

export interface InstalledMcpServer {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
  enabled?: boolean;
  scope: ExtensionScope;
  project?: string;
  projectRef?: ProjectRef;
  plugin?: SkillPlugin;
  sourcePath: string;
  /** Absent while security checks are off. */
  check?: ExtensionCheck;
}

export interface InstalledHook {
  event: string;
  matcher?: string;
  type: string;
  command?: string;
  url?: string;
  timeoutSec?: number;
  enabled?: boolean;
  scope: ExtensionScope;
  projectRef?: ProjectRef;
  /** From a machine-local settings file (`*.local.json`), which the agent keeps out of git. */
  uncommitted?: boolean;
  plugin?: SkillPlugin;
  sourcePath: string;
}

export type PluginKind = 'bundle' | 'package' | 'file';

export interface PluginContents {
  skills: number;
  mcpServers: number;
  hooks: number;
}

export interface InstalledPlugin {
  name: string;
  marketplace?: string;
  version?: string;
  description?: string;
  kind: PluginKind;
  /** On a project row, what the repository's config sets; absent when it only holds the plugin. */
  enabled?: boolean;
  /** False when a repository names a plugin with no installed copy that loads there. */
  installed?: boolean;
  contents?: PluginContents;
  /** `project` on a home row when every install was made for a single project. */
  scope?: 'project';
  projectRef?: ProjectRef;
  /** From a machine-local settings file (`*.local.json`), which the agent keeps out of git. */
  uncommitted?: boolean;
  sourcePath: string;
}

export interface AgentExtensions {
  connectorId: string;
  label: string;
  mcpServers: InstalledMcpServer[] | null;
  hooks: InstalledHook[] | null;
  plugins: InstalledPlugin[] | null;
}

export interface ExtensionsResponse {
  agents: AgentExtensions[];
  securityChecks: boolean;
}
