import type {
  AgentExtensions,
  ExtensionScope,
  ExtensionsResponse,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  ProjectRef,
} from '@claudescope/shared';
import { existsSync } from 'node:fs';
import { connectors, detectedConnectors } from '../../connectors/registry.js';
import { resolveReal } from '../../connectors/skill-md.js';
import type { AgentConnector } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { projectCwdFromCwd } from '../projects/id.js';

export interface ConnectorExtensions {
  connectorId: string;
  mcpServers: InstalledMcpServer[] | null;
  hooks: InstalledHook[] | null;
  plugins: InstalledPlugin[] | null;
}

export interface ExtensionsConnectorInfo {
  id: string;
  label: string;
}

const SCOPE_ORDER: Record<ExtensionScope, number> = { user: 0, project: 1, plugin: 2 };

const cmp = (a: string | undefined, b: string | undefined): number => (a ?? '').localeCompare(b ?? '');

function safeList<T>(c: AgentConnector, kind: string, read: (() => T[]) | undefined): T[] | null {
  if (!read) return null;
  try {
    return read();
  } catch {
    console.warn(`[extensions] ${c.id} ${kind} failed`);
    return [];
  }
}

function withProjects<T extends { sourcePath: string; projectRef?: ProjectRef }>(
  c: AgentConnector,
  kind: string,
  home: T[] | null,
  read: ((projectDir: string) => T[]) | undefined,
  installed: boolean,
  projects: ProjectRef[],
): T[] | null {
  // An agent that is not installed must not appear because a repository holds a file it would read.
  if (!read || !installed) return home;
  // With the home directory itself indexed as a project, its "in-repo" file is the agent's home config.
  const homeFiles = new Set((home ?? []).map((s) => resolveReal(s.sourcePath)));
  const inRepo = projects.flatMap((p) =>
    (safeList(c, kind, () => read(p.cwd)) ?? [])
      .filter((s) => !homeFiles.has(resolveReal(s.sourcePath)))
      .map((s) => ({ ...s, projectRef: { ...p, cwd: contractHome(p.cwd) } })),
  );
  return [...(home ?? []), ...inRepo];
}

function withProjectRef(server: InstalledMcpServer, byCwd: Map<string, ProjectRef>): InstalledMcpServer {
  const ref = server.project ? byCwd.get(projectCwdFromCwd(server.project)) : undefined;
  return ref ? { ...server, projectRef: { ...ref, cwd: contractHome(ref.cwd) } } : server;
}

export function collectInstalledExtensions(projects: ProjectRef[] = []): ConnectorExtensions[] {
  const byCwd = new Map(projects.map((p) => [p.cwd, p]));
  return connectors.map((c) => {
    const home = safeList(c, 'mcpServers', c.mcpServers?.bind(c));
    const hooks = safeList(c, 'hooks', c.hooks?.bind(c));
    const plugins = safeList(c, 'plugins', c.plugins?.bind(c));
    const installed =
      existsSync(c.sourceDir) || (home?.length ?? 0) + (hooks?.length ?? 0) + (plugins?.length ?? 0) > 0;
    return {
      connectorId: c.id,
      mcpServers:
        withProjects(c, 'projectMcpServers', home, c.projectMcpServers?.bind(c), installed, projects)?.map(
          (s) => withProjectRef(s, byCwd),
        ) ?? null,
      hooks: withProjects(c, 'projectHooks', hooks, c.projectHooks?.bind(c), installed, projects),
      plugins: withProjects(c, 'projectPlugins', plugins, c.projectPlugins?.bind(c), installed, projects),
    };
  });
}

function mcpSorted(list: InstalledMcpServer[]): InstalledMcpServer[] {
  return list
    .map((s) => ({
      ...s,
      sourcePath: contractHome(s.sourcePath),
      ...(s.project ? { project: contractHome(s.project) } : {}),
    }))
    .sort(
      (a, b) =>
        SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || cmp(a.project, b.project) || cmp(a.name, b.name),
    );
}

function hooksSorted(list: InstalledHook[]): InstalledHook[] {
  return list
    .map((h) => ({ ...h, sourcePath: contractHome(h.sourcePath) }))
    .sort(
      (a, b) =>
        SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
        cmp(a.projectRef?.cwd, b.projectRef?.cwd) ||
        cmp(a.event, b.event) ||
        cmp(a.matcher, b.matcher) ||
        cmp(a.command, b.command),
    );
}

function pluginsSorted(list: InstalledPlugin[]): InstalledPlugin[] {
  return list
    .map((p) => ({ ...p, sourcePath: contractHome(p.sourcePath) }))
    .sort(
      (a, b) =>
        cmp(a.projectRef?.cwd, b.projectRef?.cwd) ||
        cmp(a.name, b.name) ||
        cmp(a.marketplace, b.marketplace),
    );
}

export function buildExtensionsResponse(
  connectorInfos: ExtensionsConnectorInfo[],
  collected: ConnectorExtensions[],
): ExtensionsResponse {
  const byId = new Map(collected.map((c) => [c.connectorId, c]));
  const agents = connectorInfos.map((info): AgentExtensions => {
    const c = byId.get(info.id);
    return {
      connectorId: info.id,
      label: info.label,
      mcpServers: c?.mcpServers ? mcpSorted(c.mcpServers) : null,
      hooks: c?.hooks ? hooksSorted(c.hooks) : null,
      plugins: c?.plugins ? pluginsSorted(c.plugins) : null,
    };
  });

  const count = (a: AgentExtensions) =>
    (a.mcpServers?.length ?? 0) + (a.hooks?.length ?? 0) + (a.plugins?.length ?? 0);
  const supported = (a: AgentExtensions) => a.mcpServers !== null || a.hooks !== null || a.plugins !== null;
  const rank = (a: AgentExtensions) => (count(a) > 0 ? 0 : supported(a) ? 1 : 2);
  agents.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));

  return { agents, securityChecks: false };
}

export function collectExtensions(projects: ProjectRef[] = []): ExtensionsResponse {
  const collected = collectInstalledExtensions(projects);
  const infos = detectedConnectors(
    collected
      .filter((c) => (c.mcpServers?.length ?? 0) + (c.hooks?.length ?? 0) + (c.plugins?.length ?? 0) > 0)
      .map((c) => c.connectorId),
  ).map((c): ExtensionsConnectorInfo => ({ id: c.id, label: c.label }));
  return buildExtensionsResponse(infos, collected);
}
