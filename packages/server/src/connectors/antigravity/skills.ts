import { basename, join } from 'node:path';
import { antigravityDesktopDir, antigravityHome, sharedSkillsDirBeside } from '../../settings.js';
import { isLoadRecorded } from '../skill-names.js';
import type { SkillEntry } from '../types.js';
import { readSkillDirs, readSkillFile, SKILL_FILE } from '../skill-md.js';
import { registeredDirs } from './manifests.js';
import { antigravityEnabledPlugins, antigravityPluginSkills } from './plugins.js';

export function antigravitySkills(): SkillEntry[] {
  const { dirs, hides } = registeredDirs('skills.json', [SKILL_FILE]);
  const desktop = readSkillDirs([{ dir: join(antigravityDesktopDir(), 'skills'), origin: 'user' }]);
  const own = readSkillDirs([{ dir: join(antigravityHome(), 'config', 'skills'), origin: 'user' }]);
  const shared = readSkillDirs([{ dir: sharedSkillsDirBeside(antigravityHome()), origin: 'shared' }]);

  const visible = own.filter((s) => !hides(s.path));
  // A registered skill does not load when the config folder or an earlier entry has its name.
  const names = new Set(visible.map((s) => s.name));
  const registered = dirs
    .flatMap((dir) => readSkillFile(join(dir, SKILL_FILE), basename(dir), { origin: 'user' }) ?? [])
    .filter((s) => !names.has(s.name) && names.add(s.name));
  const anywhere = [...registered, ...antigravityEnabledPlugins().flatMap(antigravityPluginSkills)];

  return [
    ...desktop,
    ...visible,
    ...shared.filter((s) => !hides(s.path)),
    ...anywhere.map((s): SkillEntry => (isLoadRecorded(s) ? s : { ...s, usageUnknown: true })),
  ];
}
