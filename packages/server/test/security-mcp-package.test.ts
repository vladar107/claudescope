import { describe, expect, it } from 'vitest';
import { mcpServersFrom } from '../src/connectors/extensions/mcp.js';
import { REDACTED } from '../src/connectors/extensions/redact.js';
import { mcpPackageOf, packageKey } from '../src/data/extensions/security/mcp-package.js';

const launch = (line: string, envKeys?: string[]) => {
  const [command, ...args] = line.split(' ');
  return mcpPackageOf({ transport: 'stdio', command: command!, args, ...(envKeys ? { envKeys } : {}) });
};
const npm = (name: string, version?: string) => ({ package: { ecosystem: 'npm', name, ...(version ? { version } : {}) } });
const pypi = (name: string, version?: string) => ({ package: { ecosystem: 'PyPI', name, ...(version ? { version } : {}) } });

describe('which package a launch line runs', () => {
  it.each([
    ['npx -y @scope/name@1.2.3 --port 80', npm('@scope/name', '1.2.3')],
    ['bunx srv@1.2.3', npm('srv', '1.2.3')],
    ['pnpx srv@1.2.3', npm('srv', '1.2.3')],
    ['pnpm dlx srv@1.2.3', npm('srv', '1.2.3')],
    ['yarn dlx srv@1.2.3', npm('srv', '1.2.3')],
    ['npm exec -- srv@1.2.3', npm('srv', '1.2.3')],
    ['bun x srv@1.2.3', npm('srv', '1.2.3')],
    ['uvx srv@1.2.3', pypi('srv', '1.2.3')],
    ['uv tool run srv==1.2.3', pypi('srv', '1.2.3')],
    ['pipx run srv==1.2.3', pypi('srv', '1.2.3')],
    ['npx --package @scope/name@1.2.3 some-bin@9.9.9', npm('@scope/name', '1.2.3')],
    ['npx --package=@scope/name@1.2.3 some-bin', npm('@scope/name', '1.2.3')],
    ['uvx --from srv[cli]==1.0 some-bin', pypi('srv', '1.0')],
    ['pipx run --spec=srv==1.0 some-bin', pypi('srv', '1.0')],
    ['uvx --python 3.12 srv==1.0', pypi('srv', '1.0')],
    ['uvx -p 3.12 srv==1.0', pypi('srv', '1.0')],
    ['uvx My__Cool.-Server@1.0', pypi('my-cool-server', '1.0')],
    ['/opt/homebrew/bin/npx srv@1.2.3', npm('srv', '1.2.3')],
    ['C:\\nodejs\\npx.cmd srv@1.2.3', npm('srv', '1.2.3')],
    ['C:\\tools\\UVX.EXE srv@1.2.3', pypi('srv', '1.2.3')],
  ])('%s', (line, expected) => {
    expect(launch(line)).toEqual(expected);
  });

  it('reads a launch line kept whole in the command', () => {
    expect(mcpPackageOf({ transport: 'stdio', command: 'npx  -y @scope/name@1.2.3 --root /x' })).toEqual(
      npm('@scope/name', '1.2.3'),
    );
  });

  it('accepts a full runner path that contains a space', () => {
    expect(
      mcpPackageOf({ transport: 'stdio', command: 'C:\\Program Files\\nodejs\\npx.cmd', args: ['-y', 'srv@1.2.3'] }),
    ).toEqual(npm('srv', '1.2.3'));
  });

  it.each([
    [['uvx', 'mcp-server-git==1.2.3'], pypi('mcp-server-git', '1.2.3')],
    [['uvx', '--from', 'mcp-server-git==1.2.3', 'mcp-server-git'], pypi('mcp-server-git', '1.2.3')],
    [['uvx', 'mcp-server-git@1.2.3'], pypi('mcp-server-git', '1.2.3')],
    [['npx', '-y', '@scope/name@1.2.3'], npm('@scope/name', '1.2.3')],
  ])('still recognises %j once the config reader has redacted it', ([command, ...args], expected) => {
    const [server] = mcpServersFrom({ s: { command, args } }, { scope: 'user', sourcePath: '/x' });
    expect(mcpPackageOf(server!)).toEqual(expected);
  });

  it('keys the same name in two registries apart', () => {
    const base = { name: 'srv', version: '1.2.3' };
    expect(packageKey({ ...base, ecosystem: 'npm' })).not.toBe(packageKey({ ...base, ecosystem: 'PyPI' }));
  });
});

describe('a registry flag that spells out the default', () => {
  it.each([
    ['npx -y --registry=https://registry.npmjs.org mcp-remote https://x.test/sse', npm('mcp-remote')],
    ['npx --registry https://registry.npmjs.org/ srv@1.2.3', npm('srv', '1.2.3')],
    ['npm exec srv@1.2.3 --registry https://registry.npmjs.org', npm('srv', '1.2.3')],
    ...['-i', '--index-url', '--index', '--default-index', '--extra-index-url'].flatMap((f) => [
      [`uvx ${f} https://pypi.org/simple srv==1.2.3`, pypi('srv', '1.2.3')] as const,
      [`uvx ${f} https://pypi.org/simple/ srv`, pypi('srv')] as const,
    ]),
    ['uvx --index-url=https://pypi.org/simple/ srv==1.2.3', pypi('srv', '1.2.3')],
  ])('%s', (line, expected) => {
    const [command, ...args] = line.split(' ');
    const [server] = mcpServersFrom({ s: { command, args } }, { scope: 'user', sourcePath: '/x' });
    expect(launch(line)).toEqual(expected);
    expect(mcpPackageOf(server!)).toEqual(expected);
  });

  it.each([
    ...[
      'https://npm.acme.test',
      'http://registry.npmjs.org',
      'https://registry.npmjs.org.evil.test',
      'https://registry.npmjs.org@evil.test',
      'https://registry.npmjs.org/extra/path',
      'https://registry.npmjs.org:8443',
      'https://registryXnpmjs.org',
      'https://evil.test/https://registry.npmjs.org',
      'https://pypi.org/simple',
      REDACTED,
    ].flatMap((url) => [`npx --registry=${url} srv@1.2.3`, `npx --registry ${url} srv@1.2.3`]),
    'npx --registry= srv@1.2.3',
    'npx --registry',
    'npx --registry srv@1.2.3',
    'npx --registry=https://registry.npmjs.org --registry=https://npm.acme.test srv@1.2.3',
    'uvx --index-url http://pypi.org/simple srv==1.2.3',
    'uvx --index-url https://pypi.org.evil.test/simple srv==1.2.3',
    'uvx --index-url https://pypi.org/simple/acme srv==1.2.3',
    'uvx --index-url https://pypi.org srv==1.2.3',
    'uvx --index-url https://registry.npmjs.org srv==1.2.3',
    'uvx --index-url https://pypi.org/simple --extra-index-url https://pypi.acme.test srv==1.2.3',
  ])('is not taken for one in %s', (line) => {
    expect(launch(line)).toEqual({ reason: 'custom-registry' });
  });

  it('never outweighs a registry named in the environment', () => {
    expect(launch('npx --registry=https://registry.npmjs.org srv@1.2.3', ['npm_config_registry'])).toEqual({
      reason: 'custom-registry',
    });
  });
});

describe('flags after the package', () => {
  it.each([
    ['npm exec foo@1.0.0 --registry=https://npm.acme.test', { reason: 'custom-registry' }],
    ['npm exec @acme/private@1.2.3 --registry https://npm.acme.test', { reason: 'custom-registry' }],
    ['npm exec foo@1.0.0 arg --registry https://npm.acme.test', { reason: 'custom-registry' }],
    ['npm exec foo@1.0.0 --weird', { reason: 'unrecognized' }],
    ['npm exec foo@1.0.0 --package=bar@2.0.0', npm('bar', '2.0.0')],
    ['npm exec foo@1.0.0 --yes', npm('foo', '1.0.0')],
    ['npm exec foo@1.0.0 -- --registry x', npm('foo', '1.0.0')],
    ['npm exec foo@1.0.0 -- --weird --package=bar@2.0.0', npm('foo', '1.0.0')],
    ['npm exec -- foo@1.0.0 --registry x', npm('foo', '1.0.0')],
    ['npm exec -y -- foo@1.0.0 --port 80', npm('foo', '1.0.0')],
    ['npm exec --package=foo@1.0.0 -- some-bin --registry x', npm('foo', '1.0.0')],
  ])('are read by npm exec up to a "--": %s', (line, expected) => {
    expect(launch(line)).toEqual(expected);
  });

  it.each([
    ['npx -y foo@1.0.0 --registry x', npm('foo', '1.0.0')],
    ['pnpm dlx foo@1.0.0 --package=bar@2.0.0', npm('foo', '1.0.0')],
    ['bunx foo@1.0.0 --weird', npm('foo', '1.0.0')],
    ['uvx foo==1.0.0 --index-url x --with bar', pypi('foo', '1.0.0')],
  ])('belong to the server for other runners: %s', (line, expected) => {
    expect(launch(line)).toEqual(expected);
  });
});

describe('what counts as pinned', () => {
  it.each([
    ['npx srv@1.2.3-beta.1+build.5', '1.2.3-beta.1+build.5'],
    ['uvx srv==2.0rc1', '2.0rc1'],
    ['uvx srv==1.0.post2', '1.0.post2'],
  ])('%s is', (line, version) => {
    expect(launch(line)).toMatchObject({ package: { name: 'srv', version } });
  });

  it.each([
    'npx srv',
    'npx @scope/srv',
    'npx srv@latest',
    'npx srv@^1.0.0',
    'npx srv@~1.0.0',
    'npx srv@>=1.0.0',
    'npx srv@1.x',
    'npx srv@1.2',
    'uvx srv',
    'uvx srv@latest',
    'uvx srv>=1.0',
    'uvx srv[cli]>=1.0',
    'uvx srv~=1.4',
    'uvx srv!=1.4',
    'uvx srv==1.*',
    'uvx srv==1.0,<2',
  ])('%s is not', (line) => {
    const res = launch(line);
    expect(res).toMatchObject({ package: { name: expect.stringMatching(/^(@scope\/)?srv$/) } });
    expect(res).not.toHaveProperty('package.version');
  });
});

describe('what cannot be checked', () => {
  it.each([
    { transport: 'http', url: 'https://api.test/mcp' },
    { transport: 'sse', url: 'https://api.test/sse' },
    { transport: 'unknown' },
  ] as const)('a server without a launch line is remote: %j', (server) => {
    expect(mcpPackageOf(server)).toEqual({ reason: 'remote' });
  });

  it.each([
    'docker run -i acme/srv@1.2.3',
    'node /srv/index.js',
    '/usr/local/bin/my-npx srv@1.2.3',
    'npm run srv@1.2.3',
    'uv run srv==1.2.3',
    'npx https://host.test/srv.tgz',
    'npx git+ssh://git@github.com/o/r.git',
    'npx github:owner/repo',
    'npx owner/repo',
    'npx ./local/srv',
    'npx /abs/srv@1.2.3',
    'npx file:../srv',
    'npx srv@npm:other@1.2.3',
    'npx srv@npm:other',
    'npx srv@github:owner/repo',
    'npx srv@https://host.test/srv.tgz',
    'npx srv@file:../srv',
    'uvx --from git+https://github.com/o/r@v1.2.3 srv',
    'uvx --from ./local srv',
    'uvx --from srv@https://host.test/srv.whl srv',
    'uvx --from srv@git+https://github.com/o/r srv',
  ])('%s does not come from a registry', (line) => {
    expect(launch(line)).toEqual({ reason: 'no-registry' });
  });

  it.each([
    'npx --registry https://npm.acme.test srv@1.2.3',
    'npx --registry=https://npm.acme.test srv@1.2.3',
    'npx --package srv@1.2.3 --registry https://npm.acme.test srv',
    ...['--index-url', '--extra-index-url', '--index', '--default-index', '--find-links'].flatMap((f) => [
      `uvx ${f} https://pypi.acme.test srv==1.2.3`,
      `uvx ${f}=https://pypi.acme.test srv==1.2.3`,
    ]),
  ])('%s names its own registry', (line) => {
    expect(launch(line)).toEqual({ reason: 'custom-registry' });
  });

  it.each([
    ['npx srv@1.2.3', 'npm_config_registry'],
    ['npx srv@1.2.3', 'NPM_CONFIG_REGISTRY'],
    ['npx @acme/srv@1.2.3', 'npm_config_@acme:registry'],
    ['uvx srv==1.2.3', 'UV_INDEX_URL'],
    ['uvx srv==1.2.3', 'UV_DEFAULT_INDEX'],
    ['pipx run srv==1.2.3', 'PIP_EXTRA_INDEX_URL'],
    ['npx srv@1.2.3', 'NPM_CONFIG_USERCONFIG'],
    ['npx srv@1.2.3', 'npm_config_globalconfig'],
    ['uvx srv==1.2.3', 'UV_CONFIG_FILE'],
    ['pipx run srv==1.2.3', 'PIP_CONFIG_FILE'],
    ...['BUN_CONFIG_REGISTRY', 'YARN_NPM_REGISTRY_SERVER', 'npm_config_@acme:registry', 'My_Registry_Url'].flatMap((key) => [
      ['bunx srv@1.2.3', key],
      ['uvx srv==1.2.3', key],
    ]),
  ])('%s with %s names its own registry', (line, key) => {
    expect(launch(line, ['API_KEY', key])).toEqual({ reason: 'custom-registry' });
    expect(launch(line, ['API_KEY'])).toHaveProperty('package.version', '1.2.3');
  });

  it.each([
    'npx --mystery victim@1.2.3 srv@1.2.3',
    'npx --mystery=victim@1.2.3 srv@1.2.3',
    'npx -y --mystery victim@1.2.3',
    'uvx --mystery victim==1.2.3 srv==1.2.3',
    'npx',
    'npx -y',
    'npx --package',
    'npx -p srv@1.2.3 some-bin',
    'npx -p srv@1.2.3 some-bin@1.0.0',
    'uvx --with helper srv==1.0',
    'uvx --with=helper==1.0 srv==1.0',
    'uvx --from srv==1.0 --with helper==1.0 some-bin',
    'uvx --from',
    'pnpm dlx',
    `npx ${REDACTED}`,
    `npx srv@${REDACTED}`,
    `npx --package=${REDACTED} srv@1.2.3`,
    `uvx srv==${REDACTED}`,
  ])('%s is not guessed at', (line) => {
    expect(launch(line)).toEqual({ reason: 'unrecognized' });
  });
});
