import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectors } from '../src/connectors/registry.js';
import { ALL_PROJECT_MCP_FILES, ALL_PROJECT_SKILL_DIRS, PROJECT_LOCATIONS } from './project-locations.js';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-project-locations-')));
const repo = join(work, 'repo');
const UNDECLARED_SKILL_DIRS = ['skills', '.codex/skills', '.cursor/skills', 'packages/app/.claude/skills', 'packages/app/.agents/skills'];

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function mcpConfig(rel: string): string {
  if (rel.endsWith('.toml')) return '[mcp_servers.srv]\ncommand = "npx"\n';
  const key = rel.includes('opencode') ? 'mcp' : 'mcpServers';
  const server = key === 'mcp' ? '{ "type": "local", "command": ["npx"] }' : '{ "command": "npx" }';
  return rel.endsWith('.jsonc')
    ? `{\n  // in-repo config\n  "${key}": { "srv": ${server}, },\n}\n`
    : `{ "${key}": { "srv": ${server} } }`;
}

beforeAll(() => {
  for (const dir of [...ALL_PROJECT_SKILL_DIRS, ...UNDECLARED_SKILL_DIRS]) {
    write(`${dir}/top/SKILL.md`, '---\nname: top\n---\n');
    write(`${dir}/group/deep/SKILL.md`, '---\nname: deep\n---\n');
  }
  for (const file of ALL_PROJECT_MCP_FILES) {
    write(file, mcpConfig(file));
    write(`packages/app/${file}`, mcpConfig(file));
  }
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('project locations', () => {
  it('are stated for every registered connector', () => {
    expect(Object.keys(PROJECT_LOCATIONS).sort()).toEqual(connectors.map((c) => c.id).sort());
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads skills from exactly its own dirs', (id, c) => {
    const { skillDirs, recursiveSkillDirs = [] } = PROJECT_LOCATIONS[id]!;
    const entries = c.projectSkills?.(repo) ?? [];
    expect(entries.map((e) => relative(repo, e.path)).sort()).toEqual(
      [...skillDirs.map((d) => join(d, 'top')), ...recursiveSkillDirs.map((d) => join(d, 'group', 'deep'))].sort(),
    );
    expect(entries.every((e) => e.origin === 'project')).toBe(true);
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s reads MCP servers from exactly its own files', (id, c) => {
    const { mcpFiles } = PROJECT_LOCATIONS[id]!;
    expect(Boolean(c.projectMcpServers)).toBe(mcpFiles.length > 0);
    const servers = c.projectMcpServers?.(repo) ?? [];
    expect(servers.map((s) => relative(repo, s.sourcePath)).sort()).toEqual(mcpFiles.map((f) => join(f)).sort());
    for (const s of servers) {
      expect(s).toMatchObject({ name: 'srv', command: 'npx', scope: 'project', project: repo });
    }
  });
});

describe('in-repo MCP config that must not be read', () => {
  const LIMIT = 1024 * 1024;

  it.each(connectors.filter((c) => c.projectMcpServers).map((c) => [c.id, c] as const))(
    '%s reads a config of exactly 1 MiB and skips a larger one',
    (id, c) => {
      const dir = join(work, `sized-${id}`);
      const { mcpFiles } = PROJECT_LOCATIONS[id]!;
      const plant = (bytes: number): void => {
        for (const file of mcpFiles) {
          mkdirSync(dirname(join(dir, file)), { recursive: true });
          writeFileSync(join(dir, file), mcpConfig(file).padEnd(bytes, '\n'));
        }
      };
      plant(LIMIT);
      expect(c.projectMcpServers!(dir)).toHaveLength(mcpFiles.length);
      plant(LIMIT + 1);
      expect(c.projectMcpServers!(dir)).toEqual([]);
    },
  );

  // Out of process, so a read that never returns is a failure and not a hung test run.
  it.skipIf(process.platform === 'win32').each(['device', 'fifo', 'directory'])('returns promptly past a %s', (kind) => {
    const dir = join(work, `special-${kind}`);
    mkdirSync(dir);
    for (const ext of ['json', 'toml']) {
      const bad = join(dir, `bad.${ext}`);
      if (kind === 'device') symlinkSync('/dev/zero', bad);
      else if (kind === 'fifo') execFileSync('mkfifo', [bad]);
      else mkdirSync(bad);
    }
    writeFileSync(join(dir, 'real.json'), mcpConfig('.mcp.json'));
    writeFileSync(join(dir, 'real.toml'), mcpConfig('config.toml'));
    symlinkSync('real.json', join(dir, 'ok.json'));
    symlinkSync('real.toml', join(dir, 'ok.toml'));

    const reader = pathToFileURL(join(import.meta.dirname, '../src/connectors/project-extensions.ts')).href;
    const script = `
      import { projectMcpJson, projectMcpKey } from ${JSON.stringify(reader)};
      const dir = ${JSON.stringify(dir)};
      const json = projectMcpJson(dir, ['bad.json', 'ok.json']);
      const toml = projectMcpKey(dir, ['bad.toml', 'ok.toml'], 'mcp_servers');
      const keyed = projectMcpKey(dir, ['bad.json', 'ok.json'], 'mcpServers');
      console.log(JSON.stringify([json, toml, keyed].map((l) => l.map((s) => s.sourcePath))));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      timeout: 8_000,
      killSignal: 'SIGKILL',
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([[join(dir, 'ok.json')], [join(dir, 'ok.toml')], [join(dir, 'ok.json')]]);
  }, 15_000);
});

describe("pi's recursive project skills", () => {
  it('descend only into dirs that really are in the project, while a direct link may leave it', () => {
    const dir = join(work, 'recursive');
    const outside = join(work, 'recursive-outside');
    const skill = (path: string): void => {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), '# skill\n');
    };
    const skills = join(dir, '.pi', 'skills');
    skill(join(skills, 'group', 'nested'));
    skill(join(dir, 'vendor', 'internal'));
    skill(join(outside, 'collection', 'leaked'));
    skill(join(outside, 'single'));
    symlinkSync(join(outside, 'collection'), join(skills, 'escape'), 'dir');
    symlinkSync(join(outside, 'collection'), join(skills, 'group', 'deep-escape'), 'dir');
    symlinkSync(join(dir, 'vendor'), join(skills, 'vendored'), 'dir');
    symlinkSync(join(outside, 'single'), join(skills, 'direct'), 'dir');
    const alias = join(work, 'recursive-alias');
    symlinkSync(dir, alias, 'dir');

    const pi = connectors.find((c) => c.id === 'pi')!;
    for (const root of [dir, alias]) {
      expect(pi.projectSkills!(root).map((e) => e.dirName).sort(), root).toEqual(['direct', 'internal', 'nested']);
    }
  });
});
