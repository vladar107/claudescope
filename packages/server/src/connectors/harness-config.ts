import type { HarnessConfigKind, HarnessConfigTarget } from '@claudescope/shared';

export function globalTarget(kind: HarnessConfigKind, path: string, note?: string): HarnessConfigTarget {
  return { kind, scope: 'global', path, ...(note ? { note } : {}) };
}

export function projectTarget(kind: HarnessConfigKind, path: string, note?: string): HarnessConfigTarget {
  return { kind, scope: 'project', path, ...(note ? { note } : {}) };
}
