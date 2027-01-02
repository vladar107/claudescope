import type {
  HarnessConfigTarget,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  MemorySource,
  SkillOrigin,
  SecretPlace,
  SkillPlugin,
  ToolInteraction,
} from '@claudescope/shared';
import type { AgentId } from '../data/agents/capabilities.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../data/sessions/loader.js';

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
  fromUserText?(text: string, isMeta: boolean): InterAgentNotice | null;
  /** The report that a subagent delivered with this call, which ends its run. */
  handBack?(tool: ToolInteraction): { text?: string } | null;
  /** Whether the result of a spawning call only says that the report comes separately. */
  isAsyncLaunch?(input: unknown, resultText: string): boolean;
}

export interface SourceRoot {
  name: string;
  path: string;
}

export interface SyncFiles {
  companions(filePath: string, root: SourceRoot): string[];
  /** Where the root keeps files with records of several sessions, whether they exist now or not. */
  sharedPaths(root: SourceRoot): string[];
  sharedFiles(root: SourceRoot): string[];
  // Unattributed records may belong to projects the user excluded from sync.
  filterShared(sharedPath: string, content: string, selected: readonly string[], root: SourceRoot): string;
  /**
   * For a shared file that this machine does not have, because its text is made from another file. That one, `from`,
   * may be outside the root.
   */
  madeShared?(sharedPath: string, root: SourceRoot): { from: string; text(): string } | null;
}

export interface DiscoveredFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/** A transcript that the agent compressed. Its discovered path no longer exists. */
export interface CompressedFile {
  /** The file that holds it now. */
  path: string;
  /** Of the content, or null when only reading it tells. */
  size: number | null;
  /** The content. Rejects when the file is damaged. */
  read(): Promise<Buffer>;
}

/** Takes a folder or file that is there but cannot be read. What was indexed from it, or below it, then stays. */
export type ReportUnreadable = (path: string) => void;

export interface AuxProjections {
  titles?: string;
  prLinks?: string;
  compactions?: string;
}

/** Sessions that another app lists as its own, while their transcripts do not name the app. */
export interface SessionClients {
  /** The `surface` of these sessions. */
  client: string;
  /** A LIKE pattern for the recorded surfaces that it replaces. Any other one is more exact than the list. */
  insteadOf: string;
  sessionIds: string[];
}

export interface SubagentFiles {
  /** The run that the file holds, or nothing for a file of the main thread. */
  agentIdOf(sessionId: string, path: string): string | undefined;
  /** The run with its events up to the prompt, which is where the reading stops. */
  readHead(path: string, signal?: AbortSignal): Promise<SubagentSource>;
}

export interface ScanText {
  place: SecretPlace;
  strings: string[];
}

export interface ScanLine {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  /** Set when the row is a copy that a fork made. */
  forkedFrom: string | null;
  texts: ScanText[];
}

/** The text that the secret scan reads. When a change gives other texts, bump SCAN_REVISION in scan-texts.ts. */
export interface SecretScanSource {
  /** A file with a JSON record on each line. */
  linesPath(filePath: string): string;
  /** False when `prepare` has to write that file first, also because it lacked text that could not be read. */
  isReady(filePath: string): boolean;
  /** Null for a record that belongs to no session. */
  textsOf(record: unknown): ScanLine | null;
}

export interface AgentConnector {
  id: AgentId;

  label: string;

  // Bump when the rows this connector produces change, so that its files alone are read again.
  // An index that records no revision for the agent counts as 1.
  indexRevision: number;

  sourceDir: string;

  roots(): SourceRoot[];

  // Cross-file lookups must stay inside this root to keep machines isolated. Throws when the whole root is one
  // source that cannot be read; what else cannot be read is reported, so that the rest is still indexed.
  discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[];

  /**
   * May return files that could not be read and whose text the rows therefore lack. The rows are stored, and the
   * transcript is loaded or scanned again once one of these files can be read.
   */
  prepare?(filePath: string): Promise<string[] | void>;

  // One read of the columns that all projections use. Only for a format whose event rows each depend on
  // their own line alone: the indexer then reads just the lines added to a transcript.
  transcriptSql?(readPath: string): string;

  // `source` is a table that holds the result of transcriptSql.
  eventsProjectionSql(filePath: string, source?: string): string;

  auxProjections(filePath: string, source?: string): AuxProjections;

  secretScan: SecretScanSource;

  // Asked in every pass. Null when the list cannot be read: the sessions then keep their client.
  sessionClients?(): SessionClients | null;

  fallbackTitleCandidateSql?(sourceExpr: string, textExpr: string): string;

  /** `paths` are in the order in which their messages are shown. */
  loadSession(
    sessionId: string,
    paths: string[],
    opts?: LoadSessionOptions,
  ): Promise<SessionData>;

  // Declared when each subagent run has a file of its own, which loadSession can read without the
  // others. The session page then reads only the files of the runs it shows.
  subagentFiles?: SubagentFiles;

  // An indexed edit call never changes, and loadSession reads only the paths it gets. The indexer then
  // keeps the file edits of a session until its rows with edit calls change.
  fixedEditCalls?: true;

  statFile?(path: string): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null;

  // Declared when the agent may move or compress a transcript while discovery keeps its path. The file that holds it
  // now, or the place that cannot be looked at. The same path when it is gone.
  storedPath?(path: string): string;

  // Declared when the agent may compress a transcript. Discovery keeps its path from before that, and the size of
  // its content. Null for a transcript that is not compressed.
  compressedFile?(path: string): CompressedFile | null;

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

  // True for a user row whose text the harness wrote. Rows that open with a tag need no rule here.
  injectedTurnSql?(textExpr: string, parentTextExpr: string): string;

  // True for a session in a folder that the agent made itself, because the user chose no project for the chat.
  outsideProjectSql?(cwdExpr: string, surfaceExpr: string): string;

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
  /** A command that has to run before either of them. */
  beforeArgv?: string[];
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
