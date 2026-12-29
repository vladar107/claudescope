import type {
  HarnessConfigTarget,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  MemorySource,
  SkillOrigin,
  SkillPlugin,
} from '@claudescope/shared';
import type { AgentId } from '../data/agents/capabilities.js';
import type { LoadSessionOptions, SessionData } from '../data/sessions/loader.js';

export interface InterAgentCall {
  kind: 'message' | 'wait' | 'stop';
  target?: string;
  text?: string;
}

export interface InterAgentNotice {
  kind: 'result' | 'notification';
  from: string;
  text?: string;
  status?: string;
}

export interface InterAgentSignals {
  fromToolCall?(name: string, input: unknown): InterAgentCall | null;
  fromUserText?(text: string): InterAgentNotice | null;
  isAsyncLaunch?(input: unknown, resultText: string): boolean;
}

export interface SourceRoot {
  name: string;
  path: string;
}

export interface SyncFiles {
  companions(filePath: string, root: SourceRoot): string[];
  sharedFiles(root: SourceRoot): string[];
  // Unattributed records may belong to projects the user excluded from sync.
  filterShared(sharedPath: string, content: string, selected: readonly string[], root: SourceRoot): string;
}

export interface DiscoveredFile {
  path: string;
  mtimeMs: number;
  size: number;
}

// PROTOTYPE (CLA-70): project from an already staged table instead of reading the file again.
export interface ProjectionSource {
  table: string;
}

export interface AuxProjections {
  titles?: string;
  prLinks?: string;
  compactions?: string;
}

export interface AgentConnector {
  id: AgentId;

  label: string;

  // Bump when the rows this connector produces change, so that its files alone are read again.
  // An index that records no revision for the agent counts as 1.
  indexRevision: number;

  sourceDir: string;

  roots(): SourceRoot[];

  // Cross-file lookups must stay inside this root to keep machines isolated.
  discover(root: SourceRoot): DiscoveredFile[];

  prepare?(filePath: string): Promise<void>;

  eventsProjectionSql(filePath: string, source?: ProjectionSource): string;

  auxProjections(filePath: string, source?: ProjectionSource): AuxProjections;

  // PROTOTYPE (CLA-70): one read of the transcript that every projection can select from.
  rawStageSql?(filePath: string, readPath?: string): string;

  fallbackTitleCandidateSql?(sourceExpr: string, textExpr: string): string;

  loadSession(
    sessionId: string,
    paths: string[],
    opts?: LoadSessionOptions,
  ): Promise<SessionData>;

  statFile?(path: string): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null;

  globalMemory?(): MemorySource[];

  projectMemory?(): AgentMemoryDir[];

  projectMemorySlug?(cwd: string): string;

  skills?(): SkillEntry[];

  // Skills kept inside one project directory; entries carry origin 'project', or 'plugin' for a plugin kept there.
  projectSkills?(projectDir: string): SkillEntry[];

  subagents?(): SubagentEntry[];

  // Definitions kept inside one project directory, with origins as for skills.
  projectSubagents?(projectDir: string): SubagentEntry[];

  // Redact at the connector boundary because config values can contain credentials.
  mcpServers?(): McpServerEntry[];

  projectMcpServers?(projectDir: string): McpServerEntry[];

  refusalKindSql?(textExpr: string): string;

  mcpToolPrefix?(server: McpServerEntry): string;

  // Absent when the source can't be split per session; that alone keeps the agent out of sync.
  sync?: SyncFiles;

  interAgentSignals?: InterAgentSignals;

  hooks?(): HookEntry[];

  projectHooks?(projectDir: string): HookEntry[];

  plugins?(): PluginEntry[];

  projectPlugins?(projectDir: string): PluginEntry[];

  harnessConfig(): HarnessConfigTarget[];

  resumeSpec?(sessionId: string): ResumeSpec | null;
}

export interface ResumeSpec {
  resumeArgv: string[];
  forkArgv?: string[];
}

export interface SkillEntry {
  name: string;
  dirName: string;
  description?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  path: string;
  realPath: string;
  updatedAt: string;
  /** A load of this skill leaves no recognisable trace in a transcript. */
  usageUnknown?: true;
}

export interface SubagentEntry {
  name: string;
  aliases: string[];
  description?: string;
  model?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  path: string;
  realPath: string;
  updatedAt: string;
}

export type McpServerEntry = InstalledMcpServer;
export type HookEntry = InstalledHook;
export type PluginEntry = InstalledPlugin;

export interface AgentMemoryDir {
  slug: string;
  facts: MemorySource[];
}
