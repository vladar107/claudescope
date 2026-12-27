import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_PROJECT_LINK_PATH,
  MAX_PROJECT_LINK_RULES,
  ProjectLinkRuleError,
  ProjectMapCorruptError,
  deleteProjectLinkRule,
  readProjectLinkRules,
  resolveProjectLinks,
  setProjectLinkRule,
  type ProjectLinkRule,
  type RemoteProject,
} from '../src/data/projects/links.js';

const M = randomUUID();
const LOCAL_HOME = '/Users/alice';

function resolve(
  home: string | undefined,
  cwd: string,
  localProjects: string[],
  rules: ProjectLinkRule[] = [],
  local: { home: string; sep: string } = { home: LOCAL_HOME, sep: '/' },
) {
  const [link] = resolveProjectLinks({
    localHome: local.home,
    localSep: local.sep,
    localProjects: new Set(localProjects),
    remote: [{ machineId: M, home, projectCwd: cwd }],
    rules,
  });
  return link!;
}

const target = (home: string | undefined, cwd: string, localProjects: string[]) =>
  resolve(home, cwd, localProjects).localCwd;

describe('the home-path match', () => {
  const foo = '/Users/alice/src/foo';

  it('maps a path under the remote home onto the same path under the local home', () => {
    expect(resolve('/home/alice', '/home/alice/src/foo', [foo])).toEqual({
      machineId: M,
      remoteCwd: '/home/alice/src/foo',
      localCwd: foo,
      link: 'home-path',
      rule: null,
    });
  });

  it('never matches a sibling dir that only shares the prefix', () => {
    expect(target('/home/alice', '/home/alicex/src/foo', [foo, '/Users/alice/x/src/foo'])).toBeNull();
  });

  it('maps the home itself, and tolerates a trailing separator on either home', () => {
    expect(target('/home/alice', '/home/alice', [LOCAL_HOME])).toBe(LOCAL_HOME);
    expect(target('/home/alice/', '/home/alice/src/foo', [foo])).toBe(foo);
    expect(resolve('/home/alice', '/home/alice/src/foo', [foo], [], { home: '/Users/alice/', sep: '/' }).localCwd).toBe(foo);
  });

  it('never matches under a root home', () => {
    expect(target('/', '/src/foo', [foo, '/Users/alice'])).toBeNull();
    expect(target('C:\\', 'C:\\src\\foo', [foo])).toBeNull();
    expect(target('C:/', 'C:/src/foo', [foo])).toBeNull();
    expect(resolve('/home/alice', '/home/alice/src/foo', ['/src/foo'], [], { home: '/', sep: '/' }).localCwd).toBeNull();
  });

  it('maps a Windows remote path onto a POSIX local home, and a POSIX one onto a Windows home', () => {
    expect(target('C:\\Users\\alice', 'C:\\Users\\alice\\src\\foo', [foo])).toBe(foo);
    expect(target('C:/Users/alice', 'C:/Users/alice/src/foo', [foo])).toBe(foo);
    expect(target('C:\\Users\\alice', 'C:\\Users\\alicex\\src\\foo', [foo])).toBeNull();
    const win = { home: 'C:\\Users\\alice', sep: '\\' };
    expect(resolve('/home/alice', '/home/alice/src/foo', ['C:\\Users\\alice\\src\\foo'], [], win).localCwd).toBe(
      'C:\\Users\\alice\\src\\foo',
    );
  });

  it('compares a Windows drive letter case-insensitively and accepts either separator under a Windows home', () => {
    for (const home of ['C:\\Users\\alice', 'c:/Users/alice', 'C:\\Users\\alice\\']) {
      for (const cwd of ['c:\\Users\\alice\\src\\foo', 'C:/Users/alice/src/foo', 'C:\\Users/alice\\src/foo']) {
        expect(target(home, cwd, [foo])).toBe(foo);
      }
    }
    expect(target('C:\\Users\\alice', 'C:/Users/alicex/src/foo', [foo])).toBeNull();
    expect(target('C:\\Users\\alice', 'D:\\Users\\alice\\src\\foo', [foo])).toBeNull();
    expect(target('C:\\Users\\alice', 'C:\\users\\alice\\src\\foo', [foo])).toBeNull();
  });

  it('drops empty segments but never normalises `..`, and needs an exact local project', () => {
    expect(target('/home/alice', '/home/alice//src///foo/', [foo])).toBe(foo);
    expect(target('/home/alice', '/home/alice/src/../src/foo', [foo])).toBeNull();
    expect(target('/home/alice', '/home/alice/src/foo', ['/Users/alice/src/Foo'])).toBeNull();
  });

  it('matches nothing under another home, or without a home', () => {
    expect(target('/home/bob', '/home/alice/src/foo', [foo])).toBeNull();
    expect(target(undefined, '/home/alice/src/foo', [foo])).toBeNull();
    expect(target('home/alice', 'home/alice/src/foo', [foo])).toBeNull();
  });
});

describe('rules', () => {
  const foo = '/Users/alice/src/foo';
  const bar = '/Users/alice/src/bar';
  const cwd = '/home/alice/src/foo';
  const rule = (localCwd: string | null): ProjectLinkRule => ({ machineId: M, remoteCwd: cwd, localCwd });

  it('a manual rule wins over the home-path match', () => {
    expect(resolve('/home/alice', cwd, [foo, bar], [rule(bar)])).toMatchObject({ localCwd: bar, link: 'manual', rule: 'link' });
  });

  it('a manual rule links with no home at all', () => {
    expect(resolve(undefined, '/srv/build/foo', [bar], [{ ...rule(bar), remoteCwd: '/srv/build/foo' }])).toMatchObject({
      localCwd: bar,
      link: 'manual',
    });
  });

  it('keep-separate suppresses the automatic match', () => {
    expect(resolve('/home/alice', cwd, [foo], [rule(null)])).toEqual({
      machineId: M,
      remoteCwd: cwd,
      localCwd: null,
      link: null,
      rule: 'separate',
    });
  });

  it('a rule whose target is no local project is inert: automatic matching applies, and the rule is still reported', () => {
    expect(resolve('/home/alice', cwd, [foo], [rule('/Users/alice/gone')])).toMatchObject({
      localCwd: foo,
      link: 'home-path',
      rule: 'link',
    });
    expect(resolve('/home/bob', cwd, [foo], [rule('/Users/alice/gone')])).toMatchObject({ localCwd: null, link: null, rule: 'link' });
  });

  it('a remote cwd that is itself a local project is no link, and a keep-separate rule cannot split it', () => {
    expect(resolve('/Users/alice', foo, [foo])).toEqual({ machineId: M, remoteCwd: foo, localCwd: null, link: null, rule: null });
    const own = (localCwd: string | null): ProjectLinkRule => ({ machineId: M, remoteCwd: foo, localCwd });
    expect(resolve('/Users/alice', foo, [foo], [own(null)])).toMatchObject({ localCwd: null, link: null, rule: 'separate' });
    expect(resolve('/Users/alice', foo, [foo], [own(foo)])).toMatchObject({ localCwd: null, link: null, rule: 'link' });
    expect(resolve('/Users/alice', foo, [foo, bar], [own(bar)])).toMatchObject({ localCwd: bar, link: 'manual' });
  });

  it('a rule for another machine does not apply', () => {
    expect(resolve('/home/alice', cwd, [foo, bar], [{ ...rule(bar), machineId: randomUUID() }])).toMatchObject({
      localCwd: foo,
      link: 'home-path',
      rule: null,
    });
  });
});

describe('remotes that match each other with no local project', () => {
  const A = randomUUID();
  const B = randomUUID();
  const C = randomUUID();
  const foo = '/Users/alice/src/foo';
  const bar = '/Users/alice/src/bar';
  const a = { machineId: A, home: '/home/alice', projectCwd: '/home/alice/src/foo' };
  const b = { machineId: B, home: '/Users/a.smith', projectCwd: '/Users/a.smith/src/foo' };
  const c = { machineId: C, home: '/home/carol', projectCwd: '/home/carol/src/foo' };
  const ruleOf = (r: RemoteProject, localCwd: string | null): ProjectLinkRule => ({
    machineId: r.machineId,
    remoteCwd: r.projectCwd,
    localCwd,
  });
  const targets = (remote: RemoteProject[], rules: ProjectLinkRule[] = [], localProjects: string[] = []) =>
    resolveProjectLinks({ localHome: LOCAL_HOME, localSep: '/', localProjects: new Set(localProjects), remote, rules }).map(
      ({ localCwd, link }) => [localCwd, link],
    );
  const merged = [foo, 'home-path'];
  const unlinked = [null, null];

  it('merge under the local home, also between a Windows and a POSIX home', () => {
    expect(targets([a, b])).toEqual([merged, merged]);
    const win = { machineId: C, home: 'C:\\Users\\carol', projectCwd: 'c:/Users/carol/src/foo' };
    expect(targets([a, win])).toEqual([merged, merged]);
  });

  it('never merge two paths of one machine, a path outside the home, or a machine with no home', () => {
    expect(targets([a, { ...a, projectCwd: '/home/alice//src/foo' }])).toEqual([unlinked, unlinked]);
    expect(targets([a, { ...b, projectCwd: '/srv/src/foo' }])).toEqual([unlinked, unlinked]);
    expect(targets([a, { ...b, home: undefined }])).toEqual([unlinked, unlinked]);
  });

  it('keep a shared raw path unlinked until a machine with another home matches it', () => {
    const twin = { ...a, machineId: C };
    expect(targets([a, twin])).toEqual([unlinked, unlinked]);
    expect(targets([a, twin, b])).toEqual([merged, merged, merged]);
  });

  it('merge onto a remote already at the merged path, which is itself no link', () => {
    const atTarget = { machineId: C, home: LOCAL_HOME, projectCwd: foo };
    expect(targets([a, atTarget])).toEqual([merged, unlinked]);
    expect(targets([atTarget, a, b])).toEqual([unlinked, merged, merged]);
    expect(targets([a, atTarget], [ruleOf(atTarget, null)])).toEqual([unlinked, unlinked]);
  });

  it('do not count a keep-separate rule or an active manual link towards a merge', () => {
    expect(targets([a, b], [ruleOf(a, null)])).toEqual([unlinked, unlinked]);
    expect(targets([a, b, c], [ruleOf(a, null)])).toEqual([unlinked, merged, merged]);
    expect(targets([a, b], [ruleOf(a, bar)], [bar])).toEqual([[bar, 'manual'], unlinked]);
    expect(targets([a, b, c], [ruleOf(a, bar)], [bar])).toEqual([[bar, 'manual'], merged, merged]);
  });

  it('merge despite a manual rule whose target is no local project', () => {
    expect(targets([a, b], [ruleOf(a, '/Users/alice/gone')])).toEqual([merged, merged]);
    expect(targets([a, b], [ruleOf(a, foo)])).toEqual([merged, merged]);
  });
});

describe('the rule store', () => {
  let work: string;
  let path: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'claudescope-project-map-'));
    mkdirSync(join(work, 'state'));
    path = join(work, 'state', 'project-map.json');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('round-trips rules, replaces one per key, and writes owner-only with no temp file left', () => {
    expect(readProjectLinkRules(path)).toEqual({ rules: [], corrupt: false });
    setProjectLinkRule(M, '/a', '/Users/alice/a', path);
    setProjectLinkRule(M, '/b', null, path);
    setProjectLinkRule(M, '/a', '/Users/alice/a2', path);
    expect(readProjectLinkRules(path)).toEqual({
      rules: [
        { machineId: M, remoteCwd: '/a', localCwd: '/Users/alice/a2' },
        { machineId: M, remoteCwd: '/b', localCwd: null },
      ],
      corrupt: false,
    });
    if (process.platform !== 'win32') expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(work, 'state'))).toEqual(['project-map.json']);

    expect(deleteProjectLinkRule(M, '/a', path)).toBe(true);
    expect(deleteProjectLinkRule(M, '/a', path)).toBe(false);
    expect(readProjectLinkRules(path).rules).toEqual([{ machineId: M, remoteCwd: '/b', localCwd: null }]);
  });

  it.each([
    ['not JSON', '{"version": 1, "links": ['],
    ['another version', JSON.stringify({ version: 2, links: [] })],
    ['an invalid rule', JSON.stringify({ version: 1, links: [{ machineId: 'not-an-id', remoteCwd: '/a', localCwd: null }] })],
    ['a non-string target', JSON.stringify({ version: 1, links: [{ machineId: M, remoteCwd: '/a', localCwd: 7 }] })],
    [
      'too many rules',
      JSON.stringify({
        version: 1,
        links: Array.from({ length: MAX_PROJECT_LINK_RULES + 1 }, (_, i) => ({ machineId: M, remoteCwd: `/p${i}`, localCwd: null })),
      }),
    ],
  ])('a file with %s applies no rules and is never overwritten', (_label, content) => {
    setProjectLinkRule(M, '/seed', null, path);
    writeFileSync(path, content);
    expect(readProjectLinkRules(path)).toEqual({ rules: [], corrupt: true });
    expect(() => setProjectLinkRule(M, '/a', null, path)).toThrow(ProjectMapCorruptError);
    expect(() => deleteProjectLinkRule(M, '/a', path)).toThrow(ProjectMapCorruptError);
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('refuses an invalid rule, an oversized path, and a rule past the cap', () => {
    expect(() => setProjectLinkRule('nope', '/a', null, path)).toThrow(ProjectLinkRuleError);
    expect(() => setProjectLinkRule(M, '', null, path)).toThrow(ProjectLinkRuleError);
    expect(() => setProjectLinkRule(M, '/a', '', path)).toThrow(ProjectLinkRuleError);
    expect(() => setProjectLinkRule(M, `/${'a'.repeat(MAX_PROJECT_LINK_PATH)}`, null, path)).toThrow(ProjectLinkRuleError);

    const full = Array.from({ length: MAX_PROJECT_LINK_RULES }, (_, i) => ({ machineId: M, remoteCwd: `/p${i}`, localCwd: null }));
    writeFileSync(path, JSON.stringify({ version: 1, links: full }));
    expect(() => setProjectLinkRule(M, '/one-more', null, path)).toThrow(ProjectLinkRuleError);
    setProjectLinkRule(M, '/p0', '/Users/alice/p0', path);
    expect(readProjectLinkRules(path).rules).toHaveLength(MAX_PROJECT_LINK_RULES);
  });
});
