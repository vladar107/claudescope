/**
 * Google Antigravity memory — read live from `~/.gemini`, never indexed.
 *
 * Antigravity's global rules (the analog of `~/.claude/CLAUDE.md`), as both the
 * app and the CLI load them: the standalone `GEMINI.md` / `AGENTS.md` in
 * `~/.gemini/` and in `~/.gemini/config/`, plus the modular rules in
 * `~/.gemini/config/rules/*.md`. A modular rule without a valid `trigger`
 * frontmatter is silently discarded by Antigravity, so it is left out here too.
 *
 * No per-project memory: Antigravity's per-conversation `brain/<id>/` docs
 * (implementation_plan.md, task.md, walkthrough.md) are session artifacts, not a
 * cross-session per-project store, so `projectMemory()` is omitted.
 *
 * STRICTLY READ-ONLY with respect to ~/.gemini — files are only ever read.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { antigravityHome } from '../../settings.js';
import { contractHome } from '../../util/paths.js';
import { parseFrontmatterFields, resolveReal } from '../skill-md.js';

const RULE_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);

/** The immediate `*.md` children of the global `rules/` dir, sorted; absent → `[]`. */
function ruleFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Antigravity's global, cross-project memory. Absent for most users → `[]`, never
 * an error. Paths that resolve to the same file (symlinks) are listed once.
 */
export function antigravityGlobalMemory(): MemorySource[] {
  const home = antigravityHome();
  const config = join(home, 'config');
  const rulesDir = join(config, 'rules');
  const candidates: { path: string; title: string; rule?: true }[] = [
    { path: join(home, 'GEMINI.md'), title: 'GEMINI.md (global)' },
    { path: join(home, 'AGENTS.md'), title: 'AGENTS.md (global)' },
    { path: join(config, 'GEMINI.md'), title: 'config/GEMINI.md (global)' },
    { path: join(config, 'AGENTS.md'), title: 'config/AGENTS.md (global)' },
    ...ruleFiles(rulesDir).map((name) => ({
      path: join(rulesDir, name),
      title: `rules/${name} (global)`,
      rule: true as const,
    })),
  ];
  const seen = new Set<string>();
  const out: MemorySource[] = [];
  for (const c of candidates) {
    try {
      const markdown = readFileSync(c.path, 'utf8');
      if (!markdown.trim()) continue;
      if (c.rule && !RULE_TRIGGERS.has(parseFrontmatterFields(markdown, ['trigger']).trigger ?? '')) continue;
      const real = resolveReal(c.path);
      if (seen.has(real)) continue;
      seen.add(real);
      out.push({
        provenance: 'user-authored',
        kind: 'document',
        title: c.title,
        markdown,
        sourcePath: contractHome(c.path),
        updatedAt: new Date(statSync(c.path).mtimeMs).toISOString(),
      });
    } catch {
      /* absent → skip */
    }
  }
  return out;
}
