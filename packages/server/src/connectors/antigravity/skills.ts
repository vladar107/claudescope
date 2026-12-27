import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { antigravityCliDir, antigravityDesktopDir, antigravityHome, sharedSkillsDirBeside } from '../../settings.js';
import { isLoadRecorded } from '../skill-names.js';
import { projectSkillsIn } from '../project-extensions.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs, readSkillFile, SKILL_FILE } from '../skill-md.js';
import { registeredDirs, repoRegisteredDirs } from './manifests.js';
import { antigravityEnabledPlugins, antigravityEnabledRepoPlugins, antigravityPluginSkills, firstToRead } from './plugins.js';

export function antigravityCliSkillDirs(): string[] {
  return [join(antigravityCliDir(), 'skills'), join(antigravityHome(), 'skills')];
}

// A registered skill does not load when the default folder or an earlier entry has its name.
function registeredSkills(dirs: string[], origin: 'user' | 'project', visible: SkillEntry[]): SkillEntry[] {
  const names = new Set(visible.map((s) => s.name));
  return dirs
    .flatMap((dir) => readSkillFile(join(dir, SKILL_FILE), basename(dir), { origin }) ?? [])
    .filter((s) => !names.has(s.name) && names.add(s.name));
}

const withUsageSignal = (s: SkillEntry): SkillEntry => (isLoadRecorded(s) ? s : { ...s, usageUnknown: true });

export function antigravitySkills(): SkillEntry[] {
  const { dirs, hides } = registeredDirs('skills.json', [SKILL_FILE]);
  // Only the CLI reads these. The app still loads a skill of the same name from another folder, so none is dropped.
  // Gemini CLI also uses ~/.gemini/skills: without agy, its skills alone would make Antigravity look installed.
  const cliDirs = existsSync(antigravityCliDir()) ? antigravityCliSkillDirs() : [];
  const cli = readSkillDirs(cliDirs.map((dir) => ({ dir, origin: 'user' as const })));
  const desktop = readSkillDirs([{ dir: join(antigravityDesktopDir(), 'skills'), origin: 'user' }]);
  const own = readSkillDirs([{ dir: join(antigravityHome(), 'config', 'skills'), origin: 'user' }]);
  const shared = readSkillDirs([{ dir: sharedSkillsDirBeside(antigravityHome()), origin: 'shared' }]);

  const visible = own.filter((s) => !hides(s.path));
  const anywhere = [...registeredSkills(dirs, 'user', visible), ...antigravityEnabledPlugins().flatMap((p) => antigravityPluginSkills(p))];

  return [
    ...cli,
    ...desktop,
    ...visible,
    ...shared.filter((s) => !hides(s.path)),
    ...anywhere.map(withUsageSignal),
  ];
}

export function antigravityProjectSkills(projectDir: string): SkillEntry[] {
  const { dirs, hides } = repoRegisteredDirs(projectDir, 'skills.json', [SKILL_FILE]);
  const visible = projectSkillsIn(projectDir, ['.agents/skills']).filter((s) => !hides(s.path));
  const unread = firstToRead();
  const anywhere = [
    ...registeredSkills(dirs, 'project', visible),
    ...antigravityEnabledRepoPlugins(projectDir).flatMap((p) => antigravityPluginSkills(p, unread)),
  ];
  return [...visible, ...anywhere.map(withUsageSignal)];
}
