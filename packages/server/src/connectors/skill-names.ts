import { join } from 'node:path';
import type { SkillEntry } from './types.js';

const SKILL_FILE_RE = /(?<![^"'\s\\\/])skills(?:\\\\|\/)([^"'\s*?,$]+?)(?:\\\\|\/)SKILL\.md(?![\w.])/g;

const PLUGIN_PATH_RE =
  /(?:^|\\\\|\/)plugins(?:\\\\|\/)(?:cache(?:\\\\|\/)[^\\\/"'\s]+(?:\\\\|\/)([^\\\/"'\s]+)(?:\\\\|\/)[^\\\/"'\s]+|(?!cache(?:\\\\|\/))([^\\\/"'\s]+))(?:(?:\\\\|\/)[^\\\/"'\s]+)*$/;

const NON_LOADING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Task', 'Agent', 'WebFetch', 'WebSearch']);

function dirNameOf(between: string): string | null {
  const segments = between.split(/\\\\|\//).filter((s) => s !== '');
  const last = segments.at(-1);
  if (!last || last === '.' || last === '..') return null;
  return last;
}

// Whether reading this skill's file is recorded under a name the skill goes by.
export function isLoadRecorded({ name, dirName, path }: SkillEntry): boolean {
  const recorded = skillNamesCsv([{ type: 'tool_use', input: { path: join(path, 'SKILL.md') } }]);
  return recorded === name || recorded === dirName;
}

export function skillNamesCsv(
  blocks: ReadonlyArray<{ type: string; name?: string; input?: unknown }>,
): string {
  const names: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'tool_use') continue;
    if (b.name === 'Skill') {
      const skill = (b.input as { skill?: unknown } | null | undefined)?.skill;
      if (typeof skill === 'string' && skill !== '' && !skill.includes(',')) names.push(skill);
      continue;
    }
    if (b.input == null || (b.name && NON_LOADING_TOOLS.has(b.name))) continue;
    const seen = new Set<string>();
    const json = JSON.stringify(b.input);
    for (const m of json.matchAll(SKILL_FILE_RE)) {
      const dir = dirNameOf(m[1] as string);
      if (!dir) continue;
      const pathPrefix = (json.slice(0, m.index).match(/[^"'\s]*$/) as RegExpMatchArray)[0].replace(
        /(?:\\\\|\/)$/,
        '',
      );
      const pluginMatch = pathPrefix.match(PLUGIN_PATH_RE);
      const plugin = pluginMatch?.[1] ?? pluginMatch?.[2];
      const name = plugin ? `${plugin}:${dir}` : dir;
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names.join(',');
}
