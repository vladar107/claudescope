import { createHash } from 'node:crypto';

export const WORKTREE_FOLD_PATTERN = String.raw`[/\\]\.claude[/\\]worktrees[/\\][^/\\]+.*$`;

const WORKTREE_FOLD = new RegExp(WORKTREE_FOLD_PATTERN);

export function projectCwdFromCwd(cwd: string): string {
  return cwd.replace(WORKTREE_FOLD, '') || cwd;
}

export function projectCwdSql(col: string): string {
  return `COALESCE(NULLIF(regexp_replace(${col}, '${WORKTREE_FOLD_PATTERN}', ''), ''), ${col})`;
}

export function projectIdFromCwd(cwd: string): string {
  const slug = cwd.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const hash8 = createHash('sha256').update(cwd).digest('hex').slice(0, 8);
  return slug ? `${slug}-${hash8}` : hash8;
}

export function displayNameFromCwd(cwd: string): string {
  const segments = cwd.split(/[/\\]/).filter(Boolean);
  return segments.length > 0 ? (segments[segments.length - 1] as string) : cwd;
}
