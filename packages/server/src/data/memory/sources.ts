import type { MemoryConnectorOverview, MemoryPreview, MemorySource } from '@claudescope/shared';
import { getConnection, queryRows } from '../../db/duckdb.js';
import { connectors } from '../../connectors/registry.js';
import type { AgentConnector } from '../../connectors/types.js';
import { displayNameFromCwd, projectIdFromCwd } from '../projects/id.js';

export interface AttributedMemory {
  connectorId: string;
  label: string;
  scope: 'global' | 'project';
  projectId?: string;
  projectDisplayName?: string;
  source: MemorySource;
}

function safeGlobal(c: AgentConnector): MemorySource[] {
  try {
    return c.globalMemory?.() ?? [];
  } catch (err) {
    console.warn(`[memory] ${c.id} globalMemory failed:`, err);
    return [];
  }
}

function safeProject(c: AgentConnector) {
  try {
    return c.projectMemory?.() ?? [];
  } catch (err) {
    console.warn(`[memory] ${c.id} projectMemory failed:`, err);
    return [];
  }
}

export async function collectMemory(): Promise<AttributedMemory[]> {
  const out: AttributedMemory[] = [];

  for (const c of connectors) {
    for (const source of safeGlobal(c)) {
      out.push({ connectorId: c.id, label: c.label, scope: 'global', source });
    }
  }

  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    'SELECT id, project_cwd FROM sessions WHERE project_cwd IS NOT NULL ORDER BY project_cwd, id',
  );

  const sessionToProject = new Map<string, string>();
  const projectByCwd = new Map<string, string>();
  const displayNames = new Map<string, string>();
  for (const r of rows) {
    const cwd = String(r.project_cwd);
    const projectId = projectIdFromCwd(cwd);
    if (r.id != null) sessionToProject.set(String(r.id), projectId);
    if (!projectByCwd.has(cwd)) projectByCwd.set(cwd, projectId);
    if (!displayNames.has(projectId)) displayNames.set(projectId, displayNameFromCwd(cwd));
  }

  const slugToProject = new Map<string, Map<string, string>>();
  for (const c of connectors) {
    const slugForCwd = c.projectMemorySlug;
    if (!slugForCwd) continue;
    const bySlug = new Map<string, string>();
    for (const [cwd, projectId] of projectByCwd) {
      const slug = slugForCwd(cwd);
      if (!bySlug.has(slug)) bySlug.set(slug, projectId);
    }
    slugToProject.set(c.id, bySlug);
  }

  for (const c of connectors) {
    for (const dir of safeProject(c)) {
      const storeProject = slugToProject.get(c.id)?.get(dir.slug);
      const projectId = storeProject ?? majorityOriginProject(dir.facts, sessionToProject);
      if (!projectId) continue;
      for (const source of dir.facts) {
        out.push({
          connectorId: c.id,
          label: c.label,
          scope: 'project',
          projectId,
          projectDisplayName: displayNames.get(projectId),
          source,
        });
      }
    }
  }

  return out;
}

function majorityOriginProject(
  facts: MemorySource[],
  sessionToProject: Map<string, string>,
): string | undefined {
  const counts = new Map<string, number>();
  for (const fact of facts) {
    const projectId = fact.originSessionId ? sessionToProject.get(fact.originSessionId) : undefined;
    if (!projectId) continue;
    counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  return [...counts.entries()].sort(([aId, aCount], [bId, bCount]) => bCount - aCount || aId.localeCompare(bId))[0]![0];
}

function hasMemoryProvider(c: AgentConnector): boolean {
  return Boolean(c.globalMemory || c.projectMemory);
}

function excerptFromMarkdown(markdown: string): string {
  let body = markdown;
  const fm = body.match(/^---\n[\s\S]*?\n---\n?/);
  if (fm) body = body.slice(fm[0].length);
  const text = body
    .replace(/`+/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[#>\-*+]+\s*/gm, '')
    .replace(/[*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 140 ? `${text.slice(0, 139).trimEnd()}…` : text;
}

function toPreview(it: AttributedMemory): MemoryPreview {
  const { source } = it;
  const description = source.description?.trim() || excerptFromMarkdown(source.markdown) || undefined;
  return {
    title: source.title,
    ...(source.category ? { category: source.category } : {}),
    ...(description ? { description } : {}),
    provenance: source.provenance,
    kind: source.kind,
    scope: it.scope,
  };
}

export function buildConnectorOverviews(
  items: AttributedMemory[],
  visibleConnectors: AgentConnector[],
): MemoryConnectorOverview[] {
  const byConnector = new Map<string, AttributedMemory[]>();
  for (const it of items) {
    const list = byConnector.get(it.connectorId);
    if (list) list.push(it);
    else byConnector.set(it.connectorId, [it]);
  }

  const overviews = visibleConnectors.map((c): MemoryConnectorOverview => {
    const mine = byConnector.get(c.id) ?? [];
    const globalFiles = mine.filter((it) => it.scope === 'global').length;
    const projectItems = mine.filter((it) => it.scope === 'project');
    const projectsWithFacts = new Set(projectItems.map((it) => it.projectId)).size;

    const latest = mine.reduce<AttributedMemory | undefined>((best, it) => {
      if (!best) return it;
      if (it.source.updatedAt > best.source.updatedAt) return it;
      if (it.source.updatedAt === best.source.updatedAt && it.source.title < best.source.title) return it;
      return best;
    }, undefined);

    return {
      connectorId: c.id,
      label: c.label,
      supported: hasMemoryProvider(c),
      globalFiles,
      projectsWithFacts,
      totalFacts: projectItems.length,
      ...(latest ? { preview: toPreview(latest) } : {}),
    };
  });

  const rank = (o: MemoryConnectorOverview) =>
    o.supported && o.preview ? 0 : o.supported ? 1 : 2;
  return overviews.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}
