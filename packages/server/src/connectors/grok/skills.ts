import { basename, dirname, join } from 'node:path';
import { grokHome, sharedSkillsDirBeside } from '../../settings.js';
import { linkedSubdirsOf, repoFilesIn } from '../extensions/config-files.js';
import { projectSkillsIn } from '../project-extensions.js';
import { readSkillDirs } from '../skill-md.js';
import { isLoadRecorded } from '../skill-names.js';
import type { SkillEntry } from '../types.js';
import { grokRepoSkillReader, grokSkillReader } from './plugin-contents.js';
import { grokHomePlugins, grokRepoPlugins } from './plugins.js';

// Skills and commands that Grok calls by their bare name, before any plugin's: its bundled ones and the user's.
function nativeNames(): Set<string> {
  const beside = ['.agents', '.claude', '.cursor'].map((agent) => join(dirname(grokHome()), agent));
  const homes = [grokHome(), ...beside];
  return new Set([
    ...[join(grokHome(), 'bundled'), ...homes].flatMap((dir) => linkedSubdirsOf(join(dir, 'skills'))),
    ...homes.flatMap((dir) => repoFilesIn(join(dir, 'commands'), '.md')).map((file) => basename(file, '.md')),
  ]);
}

// Which names a load of a plugin's skill is recorded under. No one plugin owns a bare name that something else has too.
function withRecordedNames(skills: SkillEntry[], others: SkillEntry[] = []): SkillEntry[] {
  const taken = nativeNames();
  const seen = new Set<string>();
  for (const { dirName } of [...others, ...skills]) {
    if (seen.has(dirName)) taken.add(dirName);
    seen.add(dirName);
  }
  return skills
    .map((s) => (taken.has(s.dirName) ? { ...s, dirName: s.name } : s))
    .map((s) => (isLoadRecorded(s) ? s : { ...s, usageUnknown: true as const }));
}

// Grok loads no skill of a disabled plugin, and a skill's row cannot say it is off.
const homePluginSkills = (): SkillEntry[] => grokHomePlugins().filter((p) => p.enabled).flatMap(grokSkillReader());

export function grokSkills(): SkillEntry[] {
  return [
    ...readSkillDirs([
      { dir: join(grokHome(), 'skills'), origin: 'user' },
      { dir: sharedSkillsDirBeside(grokHome()), origin: 'shared' },
    ]),
    ...withRecordedNames(homePluginSkills()),
  ];
}

export function grokProjectSkills(projectDir: string): SkillEntry[] {
  const inPlugins = grokRepoPlugins(projectDir).filter((p) => p.enabled).flatMap(grokRepoSkillReader());
  return [
    ...projectSkillsIn(projectDir, ['.grok/skills', '.agents/skills', '.claude/skills']),
    ...(inPlugins.length > 0 ? withRecordedNames(inPlugins, homePluginSkills()) : []),
  ];
}
