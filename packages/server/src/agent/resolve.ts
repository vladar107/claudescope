import type { LiveSession, ProjectMeta, SessionMeta } from '@claudescope/shared';

export type ResolveMatch = 'id' | 'live' | 'recent' | 'ambiguous' | 'none';

export interface ResolveProject {
  id: string;
  cwd: string;
  match: 'exact' | 'ancestor';
}

export interface ResolveCandidate {
  meta: SessionMeta;
  live: boolean;
}

export interface ResolveResult {
  match: ResolveMatch;
  project: ResolveProject | null;
  sessions: ResolveCandidate[];
}

const trimSep = (p: string): string => p.replace(/(?<=.)[/\\]+$/, '');

const isRoot = (p: string): boolean => /^(?:[/\\]|[A-Za-z]:[/\\]?)$/.test(p);

function containsPath(dir: string, p: string): boolean {
  if (p === dir) return true;
  if (!p.startsWith(dir)) return false;
  const next = p[dir.length];
  return next === '/' || next === '\\';
}

const segmentCount = (p: string): number => p.split(/[/\\]/).filter(Boolean).length;

function pathForms(p: string, canon: (p: string) => string): string[] {
  const raw = trimSep(p);
  const real = trimSep(canon(raw));
  return real === raw ? [raw] : [raw, real];
}

export function matchProject(
  projects: readonly ProjectMeta[],
  cwd: string,
  home: string,
  canon: (p: string) => string = (p) => p,
): ResolveProject | null {
  const target = pathForms(cwd, canon);
  const homeForms = new Set(pathForms(home, canon));

  let best: { project: ProjectMeta; exact: boolean; depth: number } | null = null;
  for (const project of projects) {
    if (!project.cwd) continue;
    for (const form of pathForms(project.cwd, canon)) {
      for (const t of target) {
        if (!containsPath(form, t)) continue;
        const exact = form === t;
        if (!exact && (isRoot(form) || homeForms.has(form))) continue;
        const depth = segmentCount(form);
        const better =
          !best ||
          (exact && !best.exact) ||
          (exact === best.exact &&
            (depth > best.depth || (depth === best.depth && project.lastActive > best.project.lastActive)));
        if (better) best = { project, exact, depth };
      }
    }
  }
  return best ? { id: best.project.id, cwd: best.project.cwd, match: best.exact ? 'exact' : 'ancestor' } : null;
}

export function resolveById(
  meta: SessionMeta,
  projects: readonly ProjectMeta[],
  live: readonly LiveSession[],
): ResolveResult {
  const listed = projects.find((p) => p.id === meta.projectId);
  const project: ResolveProject | null = listed ? { id: listed.id, cwd: listed.cwd, match: 'exact' } : null;
  const isLive = live.some((l) => l.meta.id === meta.id);
  const others = project && !isLive ? liveInProject(project, live) : [];
  if (others.length > 0) {
    return {
      match: 'ambiguous',
      project,
      sessions: [...others.map((l) => ({ meta: l.meta, live: true })), { meta, live: false }],
    };
  }
  return { match: 'id', project, sessions: [{ meta, live: isLive }] };
}

export function liveInProject(project: ResolveProject, live: readonly LiveSession[]): LiveSession[] {
  return live.filter((l) => l.meta.projectId === project.id).sort((a, b) => b.lastWriteMs - a.lastWriteMs);
}

export function resolveByProject(
  project: ResolveProject | null,
  live: readonly LiveSession[],
  recent?: SessionMeta,
): ResolveResult {
  if (!project) return { match: 'none', project: null, sessions: [] };
  const inProject = liveInProject(project, live);
  if (inProject.length === 1) {
    return { match: 'live', project, sessions: inProject.map((l) => ({ meta: l.meta, live: true })) };
  }
  if (inProject.length > 1) {
    return { match: 'ambiguous', project, sessions: inProject.map((l) => ({ meta: l.meta, live: true })) };
  }
  if (recent) return { match: 'recent', project, sessions: [{ meta: recent, live: false }] };
  return { match: 'none', project, sessions: [] };
}
