import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { connectors } from '../src/connectors/registry.js';
import { SANDBOXED_SOURCE_ENV } from './sandbox-env.js';

const HOME_ENV = ['HOME', 'USERPROFILE'];
const antigravity = connectors.find((c) => c.id === 'antigravity')!;

let work: string;
let home: string;
let repo: string;
let project: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-repo-manifests-')));
  home = join(work, 'home');
  repo = join(home, 'code', 'repo');
  project = join(repo, 'packages', 'app');
  saved = Object.fromEntries([...Object.keys(SANDBOXED_SOURCE_ENV), ...HOME_ENV].map((k) => [k, process.env[k]]));
  for (const [name, path] of Object.entries(SANDBOXED_SOURCE_ENV)) process.env[name] = join(home, path);
  for (const name of HOME_ENV) process.env[name] = home;
  mkdirSync(project, { recursive: true });
  mkdirSync(join(repo, '.git'));
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(work, { recursive: true, force: true });
});

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

function link(target: string, at: string): void {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at, 'dir');
}

function plugin(root: string, description = 'd'): void {
  const name = basename(root);
  write(join(root, 'plugin.json'), { description });
  write(join(root, 'mcp_config.json'), { mcpServers: { [`${name}-srv`]: { command: 'npx' } } });
  write(join(root, 'hooks.json'), { h: { Stop: [{ command: `./${name}.sh` }] } });
}

const skill = (root: string, description = 'd'): void =>
  write(join(root, 'SKILL.md'), `---\nname: ${basename(root)}\ndescription: ${description}\n---\n`);

const names = (list: { name: string }[]): string[] => list.map((e) => e.name).sort();
// A slow Windows runner needs about 2 s for a bounded scan; an unbounded one takes 10 s or more on a fast machine.
const BLOCKING_CPU_MS = 5000;

// CPU time, because other work on the machine makes wall time useless as a limit.
function cpuMs(run: () => void): number {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}

const homeConfig = (file: string): string => join(home, '.gemini', 'config', file);

const KINDS = [
  { file: 'plugins.json', folder: 'plugins', itemFile: 'plugin.json', plant: plugin, rows: (dir: string) => antigravity.projectPlugins!(dir) },
  { file: 'skills.json', folder: 'skills', itemFile: 'SKILL.md', plant: skill, rows: (dir: string) => antigravity.projectSkills!(dir) },
];

describe.each(KINDS)('Antigravity .agents/$file in a repository', ({ file, folder, itemFile, plant, rows }) => {
  const manifest = (content: object, dir = project): void => write(join(dir, '.agents', file), content);
  const listed = (dir = project): string[] => names(rows(dir));

  beforeEach(() => {
    for (const name of ['one', 'two']) plant(join(project, 'local', name));
    plant(join(project, 'both', 'near'));
    plant(join(repo, 'both', 'far'));
    plant(join(repo, 'shared', 'common'));
    plant(join(home, 'code', 'outside', 'secret'));
    link(join(home, 'code', 'outside'), join(project, 'escape'));
    link(join(home, 'code', 'outside', 'secret'), join(project, 'mixed', 'leaked'));
    link(join(repo, 'shared', 'common'), join(project, 'mixed', 'common'));
  });

  it.each<[string, object, string[]]>([
    ['a path in the project', { path: 'local' }, ['one', 'two']],
    ['a path that only the repository root has', { path: 'shared' }, ['common']],
    ['a path that both have', { path: './both' }, ['near']],
    ['a path up to another part of the repository', { path: '../../shared' }, ['common']],
    ['a ~/ path into the repository', { path: '~/code/repo/shared' }, ['common']],
    ['the file of one item', { path: `local/one/${itemFile}` }, ['one']],
    ['filters', { path: 'local', include_only: ['one', 'two'], exclude: ['two'] }, ['one']],
    ['a folder with one linked item that stays inside and one that leaves', { path: 'mixed' }, ['common']],
    ['a linked item named by include_only', { path: 'mixed', include_only: ['leaked', 'common'] }, ['common']],
    ['a path out of the repository', { path: '../../../outside' }, []],
    ['a ~/ path out of the repository', { path: '~/code/outside' }, []],
    ['a linked folder that leaves the repository', { path: 'escape' }, []],
    ['one item, through a link that leaves', { path: `escape/secret/${itemFile}` }, []],
  ])('takes from an entry: %s', (_case, entry, expected) => {
    manifest({ entries: [entry] });
    expect(listed()).toEqual(expected);
  });

  it('takes an absolute path only when it is inside', () => {
    manifest({ entries: [{ path: join(repo, 'shared') }, { path: join(home, 'code', 'outside') }] });
    expect(listed()).toEqual(['common']);
  });

  it('reads relative, absolute and linked inherits that stay inside, resolving their entries from the project', () => {
    manifest({
      inherits: [
        { path: 'conf/relative.json', include_only: ['one'] },
        { path: join(repo, 'conf', 'absolute.json') },
        { path: '../../../outside/leaves.json' },
        { path: join(home, 'code', 'outside', 'leaves.json') },
        { path: 'escape/leaves.json' },
      ],
    });
    write(join(project, 'conf', 'relative.json'), { entries: [{ path: 'local' }], inherits: [{ path: `.agents/${file}` }] });
    write(join(repo, 'conf', 'absolute.json'), { entries: [{ path: 'shared' }] });
    write(join(home, 'code', 'outside', 'leaves.json'), { entries: [{ path: 'both' }] });
    expect(listed()).toEqual(['common', 'one']);
  });

  it('works for a project reached through a link', () => {
    const alias = join(home, 'alias');
    link(repo, alias);
    manifest({ entries: [{ path: 'local' }, { path: join(repo, 'shared') }, { path: 'escape' }] });
    expect(listed(join(alias, 'packages', 'app'))).toEqual(['common', 'one', 'two']);
  });

  it('takes a .git file, as in a worktree, for the repository root', () => {
    rmSync(join(repo, '.git'), { recursive: true });
    write(join(repo, '.git'), 'gitdir: elsewhere\n');
    manifest({ entries: [{ path: 'shared' }, { path: '~/code/outside' }] });
    expect(listed()).toEqual(['common']);
  });

  it.each(['no repository', 'a home directory in git', 'a home directory in git behind a link'])(
    'ends at the project directory with %s around it',
    (around) => {
      rmSync(join(repo, '.git'), { recursive: true });
      if (around !== 'no repository') mkdirSync(join(home, '.git'));
      if (around.endsWith('link')) {
        link(home, join(work, 'home-link'));
        for (const name of HOME_ENV) process.env[name] = join(work, 'home-link');
      }
      manifest({ entries: [{ path: 'local' }, { path: 'shared' }, { path: '../../shared' }, { path: join(repo, 'shared') }] });
      expect(listed()).toEqual(['one', 'two']);
    },
  );

  it('lets the default folder win over a registered item of its name', () => {
    plant(join(project, '.agents', folder, 'one'), 'default');
    manifest({ entries: [{ path: 'local' }] });
    const found = rows(project).map((r) => [r.name, r.description]);
    expect(found.sort()).toEqual([['one', 'default'], ['two', 'd']]);
  });

  it('answers a hostile manifest without blocking', () => {
    for (let i = 0; i < 1500; i++) mkdirSync(join(project, 'big', `dir${i}`), { recursive: true });
    const patterns = Array.from({ length: 4000 }, (_, i) => `/none${i}`);
    const chained = (next: number) => ({
      entries: Array(4000).fill({ path: 'big', exclude: patterns.slice(0, 10) }),
      inherits: Array.from({ length: 50 }, (_, i) => ({ path: `conf/${next + i}.json`, exclude: patterns.slice(0, 100) })),
      exclude: patterns,
    });
    manifest(chained(0));
    for (let i = 0; i < 100; i++) write(join(project, 'conf', `${i}.json`), chained(i + 1));
    expect(cpuMs(() => expect(listed()).toEqual([]))).toBeLessThan(BLOCKING_CPU_MS);
  });

  it('answers chained manifests full of long patterns of different lengths without blocking', () => {
    const padding = 'p'.repeat(600 - project.length).replace(/p{100}/g, (part) => `/${part.slice(1)}`);
    const deep = join(project, 'deep', padding);
    for (let i = 0; i < 1999; i++) mkdirSync(join(deep, `dir${i}`), { recursive: true });
    plant(join(deep, 'a-real-item'));
    const exclude = Array.from({ length: 500 }, (_, i) => `/${'z'.repeat(150 + i)}`);
    const paths = ['.agents/' + file, ...Array.from({ length: 9 }, (_, i) => `conf/${i}.json`)];
    paths.forEach((path, i) => {
      const next = paths[i + 1];
      write(join(project, path), next ? { exclude, inherits: [{ path: next, exclude }] } : { exclude, entries: [{ path: deep, exclude }] });
    });
    expect(cpuMs(() => expect(listed()).toEqual(['a-real-item']))).toBeLessThan(BLOCKING_CPU_MS);
  }, 120_000);

  it('answers a manifest that names one large item under many paths without blocking', () => {
    const large = itemFile === 'SKILL.md' ? '---\nname: heavy\n---\n'.padEnd(1024 * 1024, '\n') : { pad: Array(60_000).fill({ a: 1 }) };
    write(join(project, 'heavy', itemFile), large);
    link('.', join(project, 'a'));
    link('.', join(project, 'b'));
    const path = (n: number): string => `${[...n.toString(2)].map((bit) => (bit === '1' ? 'a' : 'b')).join('/')}/heavy`;
    manifest({ entries: Array.from({ length: 2000 }, (_, n) => ({ path: path(n) })) });
    expect(cpuMs(() => expect(listed()).toEqual(['heavy']))).toBeLessThan(BLOCKING_CPU_MS);
  }, 120_000);
});

describe('Antigravity plugins that a repository turns off', () => {
  function expectOnly(on: string, off: string): void {
    const read = {
      plugins: antigravity.projectPlugins!(project).map((p) => [p.name, p.enabled]),
      servers: antigravity.projectMcpServers!(project).map((s) => [s.name, s.enabled]),
      hooks: antigravity.projectHooks!(project).map((h) => [h.command, h.enabled]),
    };
    for (const list of Object.values(read)) list.sort();
    expect(read).toEqual({
      plugins: [[off, false], [on, undefined]].sort(),
      servers: [[`${off}-srv`, false], [`${on}-srv`, undefined]].sort(),
      hooks: [[`./${off}.sh`, false], [`./${on}.sh`, undefined]].sort(),
    });
  }

  it.each([
    ["the repository's exclude", () => join(project, '.agents', 'plugins.json'), { exclude: ['muted'] }],
    ["the home manifest's exclude", () => homeConfig('plugins.json'), { exclude: ['plugins/muted'] }],
    ['config.json', () => homeConfig('config.json'), { plugins: { muted: { enabled: false } } }],
  ])('keep their rows, servers and hooks as off in the default folder: %s', (_case, path, content) => {
    for (const name of ['kept', 'muted']) plugin(join(project, '.agents', 'plugins', name));
    write(path(), content);
    expectOnly('kept', 'muted');
  });

  it('keep them too when registered and switched off by config.json', () => {
    for (const name of ['kept', 'muted']) plugin(join(project, 'tools', name));
    write(join(project, '.agents', 'plugins.json'), { entries: [{ path: 'tools' }] });
    write(homeConfig('config.json'), { plugins: { muted: { enabled: false } } });
    expectOnly('kept', 'muted');
  });
});

describe('Antigravity skills and subagents of a plugin kept in a repository', () => {
  const PLACES: [string, () => string][] = [
    ['.agents/plugins', () => join(project, '.agents', 'plugins', 'kit')],
    ['.agents/plugins.json', () => join(project, 'tools', 'kit')],
  ];
  const outside = () => join(home, 'code', 'outside');

  function pack(root: string, manifest: object): void {
    write(join(root, 'plugin.json'), manifest);
    skill(join(root, 'skills', 'usual'));
    skill(join(root, 'extra', 'declared'));
    write(join(root, 'agents', 'helper.md'), '---\nname: helper\n---\n');
    if (!root.includes('.agents')) write(join(project, '.agents', 'plugins.json'), { entries: [{ path: 'tools' }] });
  }

  const read = () => ({
    skills: antigravity.projectSkills!(project).map((s) => [s.name, s.origin, s.plugin?.name, s.usageUnknown]).sort(),
    subagents: antigravity.projectSubagents!(project).map((a) => [a.name, a.origin, a.plugin?.name]),
    counted: antigravity.projectPlugins!(project).map((p) => p.contents?.skills),
  });

  describe.each(PLACES)('through %s', (_place, root) => {
    it('are listed as those of the plugin, with an unknown usage outside a skills/ folder', () => {
      pack(root(), { skills: ['extra'] });
      expect(read()).toEqual({
        skills: [['kit:declared', 'plugin', 'kit', true], ['kit:usual', 'plugin', 'kit', undefined]],
        subagents: [['helper', 'plugin', 'kit']],
        counted: [2],
      });
    });

    it.each(['manifest', 'config.json', 'exclude'])('are not listed when the plugin is off by its %s', (by) => {
      pack(root(), { skills: ['extra'], disabled: by === 'manifest' });
      if (by === 'config.json') write(homeConfig('config.json'), { plugins: { kit: { enabled: false } } });
      if (by === 'exclude') write(homeConfig('plugins.json'), { exclude: ['kit', 'plugins/kit', 'tools/kit'] });
      expect(read()).toMatchObject({ skills: [], subagents: [] });
    });

    it('do not come from a declared path that leaves the repository, nor count there', () => {
      skill(join(outside(), 'many', 'leaked'));
      skill(join(outside(), 'single'));
      skill(join(repo, 'shared', 'common'));
      pack(root(), { skills: ['many', 'single', 'through/many', 'shared'] });
      link(join(outside(), 'many'), join(root(), 'many'));
      link(join(outside(), 'single'), join(root(), 'single'));
      link(outside(), join(root(), 'through'));
      link(join(repo, 'shared'), join(root(), 'shared'));
      const { skills, counted } = read();
      expect(skills.map(([name]) => name)).toEqual(['kit:common', 'kit:usual']);
      expect(counted).toEqual([2]);
    });

    it.each([
      ['a declared folder', ['l/extra', 'extra', 'l/l/extra']],
      ['the default folder', ['l/skills', 'l/l/skills', 'extra']],
    ])('are read once, however many ways the manifest spells %s', (_case, paths) => {
      pack(root(), { skills: paths });
      link('.', join(root(), 'l'));
      const { skills, counted } = read();
      expect(skills.map(([name]) => name)).toEqual(['kit:declared', 'kit:usual']);
      expect(counted).toEqual([2]);
    });
  });

  it('are listed for the first enabled plugin alone when several link to one folder, beside what each has of its own', () => {
    const root = (name: string) => join(project, '.agents', 'plugins', name);
    for (const name of ['one', 'two']) skill(join(project, 'shared', 'skills', name));
    write(join(project, 'shared', 'agents', 'helper.md'), '---\nname: helper\n---\n');
    for (const name of ['a-off', 'b', 'c', 'd']) {
      write(join(root(name), 'plugin.json'), { disabled: name === 'a-off', skills: ['own'] });
      for (const folder of ['skills', 'agents']) link(join('..', '..', '..', 'shared', folder), join(root(name), folder));
      skill(join(root(name), 'own', `of-${name}`));
    }
    skill(join(root('e'), 'skills', 'mine'));
    write(join(root('e'), 'agents', 'mine.md'), '---\nname: mine\n---\n');
    write(join(root('e'), 'plugin.json'), {});

    const { skills, subagents } = read();
    expect(skills.map(([name]) => name)).toEqual(['b:of-b', 'b:one', 'b:two', 'c:of-c', 'd:of-d', 'e:mine']);
    expect(subagents).toEqual([['helper', 'plugin', 'b'], ['mine', 'plugin', 'e']]);
  });
});

describe('Antigravity skills of a repository', () => {
  it.each(['repository', 'home'])("have no row when the %s manifest's exclude names them, wherever they are", (from) => {
    for (const name of ['kept', 'dropped']) {
      skill(join(project, '.agents', 'skills', name));
      skill(join(project, 'tools', `${name}-tool`));
    }
    const exclude = ['dropped', 'tools/dropped-tool'];
    write(join(project, '.agents', 'skills.json'), { entries: [{ path: 'tools' }], ...(from === 'repository' ? { exclude } : {}) });
    if (from === 'home') write(homeConfig('skills.json'), { exclude });
    expect(names(antigravity.projectSkills!(project))).toEqual(['kept', 'kept-tool']);
  });

  it('have an unknown usage only when registered outside a skills/ folder', () => {
    skill(join(project, '.agents', 'skills', 'default'));
    skill(join(project, 'more', 'skills', 'traceable'));
    skill(join(project, 'tools', 'untraceable'));
    write(join(project, '.agents', 'skills.json'), { entries: [{ path: 'more/skills' }, { path: 'tools' }] });
    const found = antigravity.projectSkills!(project).map((s) => [s.name, s.origin, s.usageUnknown]);
    expect(found.sort()).toEqual([
      ['default', 'project', undefined],
      ['traceable', 'project', undefined],
      ['untraceable', 'project', true],
    ]);
  });
});
