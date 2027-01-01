import { posix } from 'node:path';
import { rec, str } from '../json.js';
import { parseHunks } from '../unified-diff.js';
import type { PatchFile } from '../v4a-patch.js';

const fileText = (content: unknown): string => str(content).replace(/\r\n/g, '\n').replace(/\n$/, '');

/** The files of a `FileChange` item, also of one that was declined or failed. */
export function recordedFileChanges(item: Record<string, unknown>): PatchFile[] {
  return Object.entries(rec(item.changes)).flatMap(([path, value]): PatchFile[] => {
    const change = rec(value);
    if (change.type === 'add') {
      return [{ op: 'add', path, hunks: [{ oldText: '', newText: fileText(change.content) }] }];
    }
    if (change.type === 'delete') {
      return [{ op: 'delete', path, hunks: [{ oldText: fileText(change.content), newText: '' }] }];
    }
    if (change.type === 'update') {
      return [{ op: 'update', path: str(change.move_path) || path, hunks: parseHunks(str(change.unified_diff)) }];
    }
    return [];
  });
}

/** Whether the recorded files are those of the patch of a call, whose paths can be relative to `cwd`. */
export function isRecordOf(recorded: PatchFile[], patch: PatchFile[], cwd: string): boolean {
  const absolute = (path: string): string => {
    const slashed = path.replaceAll('\\', '/');
    return posix.normalize(/^(\/|[a-z]:)/i.test(slashed) ? slashed : `${cwd.replaceAll('\\', '/')}/${slashed}`);
  };
  const paths = new Set(patch.map((f) => absolute(f.path)));
  return recorded.every((f) => paths.has(absolute(f.path)));
}
