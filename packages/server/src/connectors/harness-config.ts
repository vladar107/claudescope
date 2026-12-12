/**
 * Builders for `AgentConnector.harnessConfig()`: the files of an agent's own
 * configuration that an insight can point the user at. Global paths are
 * absolute here (the data layer contracts the home dir); project paths are
 * relative to the repository root. Only documented locations belong in a
 * list, since a wrong path sends the user to edit the wrong file.
 */

import type { HarnessConfigKind, HarnessConfigTarget } from '@claudescope/shared';

export function globalTarget(kind: HarnessConfigKind, path: string, note?: string): HarnessConfigTarget {
  return { kind, scope: 'global', path, ...(note ? { note } : {}) };
}

export function projectTarget(kind: HarnessConfigKind, path: string, note?: string): HarnessConfigTarget {
  return { kind, scope: 'project', path, ...(note ? { note } : {}) };
}
