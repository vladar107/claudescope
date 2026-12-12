/**
 * `unused-skill` and `unused-subagent`: definitions installed for the harness
 * that it never invoked in the window. A skill's or subagent's description is
 * offered to the model in every session, so an unused one is a fixed context
 * cost and a source of wrong picks.
 *
 * Reuses the Skills and Subagents pages' own rollups (name/dir/alias joins,
 * realPath dedup) with the usage count narrowed to the window, so a name the
 * pages show as used is never reported unused here. A definition changed
 * after the window began is skipped: it hasn't had a full window to be used.
 * Built-in (`system`) skills are skipped too, since the user can't remove them.
 */

import type { InsightFinding, InstalledSkill, InstalledSubagent } from '@claudescope/shared';
import { hasSkillInvocationSignal, hasSubagentInvocationSignal } from '../agent-capabilities.js';
import { buildSkillsResponse, collectInstalledSkills, loadSkillUsage, skillNameAliases } from '../skills.js';
import { buildSubagentsResponse, collectInstalledSubagents, loadSubagentUsage } from '../subagents.js';
import { inScopeSql, plural, targetsOf, weeklySeries, type Detector, type InsightContext } from './context.js';

/** Rough characters per token, for the description-cost estimate. */
const CHARS_PER_TOKEN = 4;
const MIN_UNUSED = 1;
/** Fewer sessions than this say too little about what goes unused. */
export const MIN_SESSIONS_FOR_UNUSED = 10;

type Definition = Pick<InstalledSkill | InstalledSubagent, 'name' | 'description' | 'origin' | 'plugin' | 'updatedAt' | 'usage'>;

function subjectOf(d: Definition): string {
  if (d.plugin) return `${d.name} (plugin ${d.plugin.name})`;
  if (d.origin === 'shared') return `${d.name} (shared with other agents)`;
  return d.name;
}

function unusedFinding(
  ctx: InsightContext,
  kind: 'skill' | 'subagent',
  defs: Definition[],
): InsightFinding[] {
  if (ctx.sessionCount < MIN_SESSIONS_FOR_UNUSED) return [];
  const eligible = defs.filter((d) => d.origin !== 'system' && d.updatedAt < ctx.fromInstant);
  const unused = eligible.filter((d) => (d.usage?.calls ?? 0) === 0).sort((a, b) => a.name.localeCompare(b.name));
  if (unused.length < MIN_UNUSED) return [];
  const chars = unused.reduce((n, d) => n + (d.description?.length ?? 0), 0);
  const tokens = Math.round((chars / CHARS_PER_TOKEN) * ctx.sessionCount);
  const noun = kind === 'skill' ? 'skill' : 'subagent';
  return [
    {
      detector: kind === 'skill' ? 'unused-skill' : 'unused-subagent',
      severity: unused.length >= 10 ? 'medium' : 'low',
      title: `${plural(unused.length, noun)} of ${eligible.length} never ${kind === 'skill' ? 'loaded' : 'spawned'} in the window`,
      detail: `Installed before the window began and not invoked once in ${plural(ctx.sessionCount, 'session')}.`,
      suggestion:
        kind === 'skill'
          ? 'Remove or disable the skills you no longer need; for one you do need, sharpen its description so it triggers.'
          : 'Remove the subagent definitions you no longer need; for one you do need, say in the instructions when to use it.',
      occurrences: unused.length,
      sessions: 0,
      weekly: weeklySeries(ctx.weeks, new Map()),
      ...(tokens > 0
        ? {
            estimatedSavings: {
              tokens,
              basis: `their descriptions (~${Math.round(chars / CHARS_PER_TOKEN)} tokens) are offered in each of ${plural(ctx.sessionCount, 'session')}`,
            },
          }
        : {}),
      evidence: [],
      subjects: unused.map(subjectOf),
      targets: targetsOf(ctx, [kind === 'skill' ? 'skills' : 'subagents']),
    },
  ];
}

export const unusedSkill: Detector = {
  id: 'unused-skill',
  unavailable: (c) =>
    !c.skills
      ? `Claudescope doesn't read ${c.label}'s installed skills.`
      : hasSkillInvocationSignal(c.id)
        ? null
        : `${c.label} transcripts don't record a skill load.`,
  run: async (ctx) => {
    const collected = collectInstalledSkills();
    const usage = await loadSkillUsage(skillNameAliases(collected), [inScopeSql(ctx, 's.id')]);
    const info = { id: ctx.connector.id, label: ctx.connector.label, supported: true };
    const agent = buildSkillsResponse([info], collected, usage).agents[0];
    return unusedFinding(ctx, 'skill', agent?.skills ?? []);
  },
};

export const unusedSubagent: Detector = {
  id: 'unused-subagent',
  unavailable: (c) =>
    !c.subagents
      ? `Claudescope doesn't read ${c.label}'s subagent definitions.`
      : hasSubagentInvocationSignal(c.id)
        ? null
        : `${c.label} transcripts don't record a subagent spawn.`,
  run: async (ctx) => {
    const collected = collectInstalledSubagents();
    const usage = await loadSubagentUsage([inScopeSql(ctx, 's.id')]);
    const info = { id: ctx.connector.id, label: ctx.connector.label, supported: true };
    const agent = buildSubagentsResponse([info], collected, usage).agents[0];
    return unusedFinding(ctx, 'subagent', agent?.subagents ?? []);
  },
};
