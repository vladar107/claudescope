import { join, sep } from 'node:path';
import { KEPT_DIR } from './config.js';

export function isKeptPath(path: string): boolean {
  return path.startsWith(KEPT_DIR + sep);
}

/** Where the links to the files of a source root are, in the layout of a sync mirror. */
export function keptRootPath(connectorId: string, rootName: string): string {
  return join(KEPT_DIR, connectorId, rootName);
}
