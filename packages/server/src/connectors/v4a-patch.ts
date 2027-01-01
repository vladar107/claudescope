import type { ToolUseBlock } from '@claudescope/shared';
import type { Hunk } from './unified-diff.js';

export interface PatchFile {
  op: 'add' | 'update' | 'delete';
  path: string;
  hunks: Hunk[];
}

export function parseApplyPatch(patch: string): PatchFile[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (!lines.some((l) => l.startsWith('*** Begin Patch'))) return [];
  const files: PatchFile[] = [];
  const fileRef: { cur: PatchFile | null } = { cur: null };
  const hunkRef: { cur: { old: string[]; neu: string[] } | null } = { cur: null };
  const flushHunk = (): void => {
    if (fileRef.cur && hunkRef.cur) {
      fileRef.cur.hunks.push({
        oldText: hunkRef.cur.old.join('\n'),
        newText: hunkRef.cur.neu.join('\n'),
      });
    }
    hunkRef.cur = null;
  };
  const openFile = (op: PatchFile['op'], path: string): void => {
    flushHunk();
    fileRef.cur = { op, path: path.trim(), hunks: [] };
    files.push(fileRef.cur);
  };
  for (const line of lines) {
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) {
      flushHunk();
      fileRef.cur = null;
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\*\*\* Add File: (.+)$/))) {
      openFile('add', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Update File: (.+)$/))) {
      openFile('update', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Delete File: (.+)$/))) {
      openFile('delete', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Move to: (.+)$/))) {
      if (fileRef.cur) fileRef.cur.path = m[1]!.trim();
      continue;
    }
    if (line.startsWith('*** ')) continue;
    if (!fileRef.cur || fileRef.cur.op === 'delete') continue;
    if (line.startsWith('@@')) {
      flushHunk();
      hunkRef.cur = { old: [], neu: [] };
      continue;
    }
    const tag = line[0];
    if (tag !== ' ' && tag !== '-' && tag !== '+') continue;
    if (!hunkRef.cur) hunkRef.cur = { old: [], neu: [] };
    const body = line.slice(1);
    if (tag === ' ') {
      hunkRef.cur.old.push(body);
      hunkRef.cur.neu.push(body);
    } else if (tag === '-') {
      hunkRef.cur.old.push(body);
    } else {
      hunkRef.cur.neu.push(body);
    }
  }
  flushHunk();
  return files.filter((f) => f.path);
}

export function patchFileStatus(f: PatchFile): string {
  const verb = f.op === 'add' ? 'Created' : f.op === 'delete' ? 'Deleted' : 'Updated';
  return `${verb} ${f.path}`;
}

export function patchFileToolUse(f: PatchFile, id: string): ToolUseBlock {
  if (f.op === 'add') {
    const content = f.hunks
      .map((h) => h.newText)
      .filter((t) => t.length > 0)
      .join('\n');
    return { type: 'tool_use', id, name: 'Write', input: { file_path: f.path, content } };
  }
  if (f.op === 'delete') {
    // A V4A patch does not say what it deletes, so it has no hunks here.
    const old_string = f.hunks.map((h) => h.oldText).join('\n');
    return { type: 'tool_use', id, name: 'Edit', input: { file_path: f.path, old_string, new_string: '' } };
  }
  const edits = f.hunks.map((h) => ({ old_string: h.oldText, new_string: h.newText }));
  return { type: 'tool_use', id, name: 'MultiEdit', input: { file_path: f.path, edits } };
}
