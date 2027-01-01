import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource, RawEvent } from '@claudescope/shared';
import { antigravityCliDir, antigravityDesktopDir, antigravityHome, antigravitySourceDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type {
  AgentConnector,
  AuxProjections,
  DiscoveredFile,
  ReportUnreadable,
  SourceRoot,
  SyncFiles,
} from '../types.js';
import { filterJsonlEntries, isFileWithin, segmentsUnder, sharedFileAt } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import {
  convDirFromPath,
  getContext,
  listTranscripts,
  parseAntigravitySession,
  ancestorConvIds,
  sideFactsMark,
  subagentMetaFor,
  toCanonicalRows,
  uploadedImagePaths,
} from './normalize.js';
import {
  antigravityHookEntries,
  antigravityHooksPath,
  antigravityMcpConfigPath,
  antigravityMcpServers,
  antigravityMcpToolPrefix,
  antigravityPlugins,
  antigravityProjectHooks,
  antigravityProjectMcpServers,
  antigravityProjectPlugins,
} from './extensions.js';
import { antigravityGlobalMemory } from './memory.js';
import { summariesDbPath, syncedSummariesPath, syncedSummariesText } from './summaries.js';
import { antigravityCliSkillDirs, antigravityProjectSkills, antigravitySkills } from './skills.js';
import { antigravityProjectSubagents, antigravitySubagents } from './subagents.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';

const cache = ndjsonCache('antigravity');

function roots(): SourceRoot[] {
  return [
    { name: 'cli', path: antigravityCliDir() },
    { name: 'app', path: antigravityDesktopDir() },
  ];
}

function discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const transcripts = listTranscripts(root.path, unreadable);
  if (transcripts.length === 0) return [];
  const ctx = getContext(root.path);
  const { subagents } = ctx;
  const mtimeByConv = new Map(transcripts.map((t) => [t.convId, t.mtimeMs]));
  const out: DiscoveredFile[] = [];
  for (const t of transcripts) {
    const ancestors = ancestorConvIds(t.convId, subagents);
    const mtimeMs =
      ancestors.length === 0
        ? t.mtimeMs
        : Math.max(t.mtimeMs, ...ancestors.map((c) => mtimeByConv.get(c) ?? 0)) + ancestors.length;
    const mark = sideFactsMark(t.path, ctx);
    out.push({ path: t.path, mtimeMs: mtimeMs + mark.ms, size: t.size + mark.bytes });
  }
  return out;
}

async function prepare(filePath: string): Promise<void> {
  const session = parseAntigravitySession(filePath);
  cache.write(filePath, session ? toCanonicalRows(session, filePath) : null);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath));
}

function auxProjections(filePath: string): AuxProjections {
  return {
    titles: titlesProjectionSql(cache.path(filePath)),
    compactions: compactionsProjectionSql(cache.path(filePath)),
  };
}

async function loadSession(
  sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  opts.signal?.throwIfAborted();
  const present = paths.filter((p) => existsSync(p));
  const resolveImages = opts.resolveImages ?? true;
  const mainEvents: RawEvent[] = [];
  const subagents: SubagentSource[] = [];
  const read = (p: string) => ({ p, parsed: parseAntigravitySession(p, { resolveImages }) });
  for (const { p, parsed } of await readEach(present, opts.signal, read)) {
    if (!parsed) continue;
    if (parsed.convId === sessionId) {
      mainEvents.push(...parsed.events);
    } else {
      const meta = subagentMetaFor(p);
      const parentAgentId =
        meta && meta.parentConvId !== sessionId ? meta.parentConvId : undefined;
      subagents.push({
        agentId: parsed.convId,
        agentType: meta?.agentType ?? '',
        description: meta?.description ?? '',
        ...(meta?.prompt ? { prompt: meta.prompt } : {}),
        ...(meta?.toolUseId ? { toolUseId: meta.toolUseId } : {}),
        ...(parentAgentId ? { parentAgentId } : {}),
        events: parsed.events,
      });
    }
  }
  if (mainEvents.length === 0 && subagents.length > 0) {
    return { mainEvents: subagents.flatMap((s) => s.events), subagents: [] };
  }
  return { mainEvents, subagents };
}

function globalMemory(): MemorySource[] {
  return antigravityGlobalMemory();
}

const sync: SyncFiles = {
  companions: (filePath) => {
    const convDir = convDirFromPath(filePath);
    return uploadedImagePaths(filePath).filter((p) => isFileWithin(convDir, p));
  },
  sharedPaths: (root) => [join(root.path, 'history.jsonl'), syncedSummariesPath(root.path)],
  sharedFiles: (root) => [
    ...sharedFileAt(root, 'history.jsonl'),
    ...(isFileWithin(root.path, summariesDbPath(root.path)) ? [syncedSummariesPath(root.path)] : []),
  ],
  madeShared: (sharedPath, root) =>
    sharedPath === syncedSummariesPath(root.path)
      ? { from: summariesDbPath(root.path), text: () => syncedSummariesText(root.path) }
      : null,
  filterShared(sharedPath, content, selected, root) {
    if (!sync.sharedPaths(root).includes(sharedPath)) return '';
    const convIds = new Set<string>();
    for (const p of selected) {
      const segs = segmentsUnder(root.path, p);
      if (
        segs?.length === 5 &&
        segs[0] === 'brain' &&
        segs[2] === '.system_generated' &&
        segs[3] === 'logs' &&
        segs[4] === 'transcript_full.jsonl'
      ) {
        convIds.add(segs[1]!);
      }
    }
    return filterJsonlEntries(
      content,
      (e) => typeof e.conversationId === 'string' && convIds.has(e.conversationId),
    );
  },
};

export const antigravityConnector: AgentConnector = {
  id: 'antigravity',
  label: 'Antigravity',
  indexRevision: 3,
  get sourceDir() {
    return antigravitySourceDir();
  },
  roots,
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  sync,
  globalMemory,
  skills: antigravitySkills,
  projectSkills: antigravityProjectSkills,
  subagents: antigravitySubagents,
  projectSubagents: antigravityProjectSubagents,
  mcpServers: antigravityMcpServers,
  projectMcpServers: antigravityProjectMcpServers,
  mcpToolPrefix: antigravityMcpToolPrefix,
  hooks: antigravityHookEntries,
  projectHooks: antigravityProjectHooks,
  plugins: antigravityPlugins,
  projectPlugins: antigravityProjectPlugins,
  harnessConfig: () => [
    g('instructions', join(antigravityHome(), 'GEMINI.md')),
    g('instructions', join(antigravityHome(), 'config', 'rules')),
    p('instructions', 'AGENTS.md'),
    g('settings', join(antigravityHome(), 'antigravity-cli', 'settings.json'), 'permissions'),
    g('hooks', antigravityHooksPath()),
    p('hooks', '.agents/hooks.json'),
    g('skills', join(antigravityHome(), 'config', 'skills')),
    g('skills', join(antigravityHome(), 'config', 'skills.json')),
    ...antigravityCliSkillDirs().map((dir) => g('skills', dir)),
    g('subagents', join(antigravityHome(), 'config', 'agents')),
    g('mcp', antigravityMcpConfigPath(), 'mcpServers'),
  ],
  resumeSpec: (id) => ({ resumeArgv: ['agy', '--conversation', id] }),
};
