import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeStyleHooks, copilotHooks } from '../src/connectors/extensions/hooks.js';
import { mcpServersFrom } from '../src/connectors/extensions/mcp.js';
import { stripJsonc } from '../src/connectors/extensions/config-files.js';
import { redactArgs, redactCommandLine, sanitizeUrl } from '../src/connectors/extensions/redact.js';

const SECRET = 'S3cr3tValue9f8e7d6c5b4a3210zz';
const PADDED_KEY = 'gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789ab-_cd=';

describe('redactArgs', () => {
  it.each([
    [['--token', SECRET]],
    [['--api-key', SECRET]],
    [['-p', 'x', '--password', SECRET]],
    [[`--access-token=${SECRET}`]],
    [[`--header=Authorization: Bearer ${SECRET}`]],
    [[`API_KEY=${SECRET}`]],
    [[`FOO=${SECRET}`]],
    [[`sk-ant-${SECRET}`]],
    [[`ghp_${SECRET}`]],
    [[SECRET]],
    [[`https://user:${SECRET}@example.com/mcp`]],
    [[`https://example.com/mcp?key=${SECRET}`]],
    [['@mcp/server-postgres', 'postgresql://admin:hunter2pw@db.local/app']],
    [['redis://:hunter2pw@cache.local:6379']],
    [['wss://h.example.com/ws?token=hunter2pw']],
    [['-u', 'admin:hunter2pw']],
    [['--user', 'admin:hunter2pw']],
    [['-phunter2pw']],
    [['--pat', 'hunter2pw']],
    [[`{"apiKey":"hunter2pw","name":"x"}`]],
    [[`{"config":{"key":"sk-ant-api03-${SECRET}"}}`]],
    [[`x"https://h.example.com/?t=hunter2pw"`]],
    [['--secret-key', 'hunter2pw']],
    [['--passphrase', 'hunter2pw']],
    [['"--token"', 'hunter2pw']],
    [['x-api-key=hunter2pw']],
    [[`{"SECRET_KEY":"hunter2pw"}`]],
    [['-H', 'X-Api-Token: hunter2pw']],
    [['git+https://user:hunter2pw@github.com/o/p.git']],
  ])('drops the secret from %j', (args) => {
    const out = JSON.stringify(redactArgs(args));
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('hunter2pw');
  });

  it('keeps ordinary launch args readable', () => {
    const args = [
      '-y',
      '@modelcontextprotocol/server-filesystem@1.2.3',
      '/Users/me/src',
      '--read-only',
      '--user-data-dir',
      '/tmp/profile',
      'run',
    ];
    expect(redactArgs(args)).toEqual(args);
  });
});

describe('one argument holding whitespace', () => {
  it.each([
    ['--token=hush hush', '--token=•••'],
    [`--password=it's "hush" hush`, '--password=•••'],
    ['API_KEY=hush hush', 'API_KEY=•••'],
    ['API_KEY=hush\nhush', 'API_KEY=•••'],
    ['X-Api-Key: hush hush', 'X-Api-Key: •••'],
    ["X-Api-Key: it's hush", 'X-Api-Key: •••'],
    ['Authorization: Bearer hush hush', 'Authorization: Bearer •••'],
    ['Authorization: Basic hush hush', 'Authorization: Basic •••'],
    ['Authorization: Token hush hush', 'Authorization: Token •••'],
    ['--env=API_KEY=hush hush', '--env=API_KEY=•••'],
    ['--docker-arg=--env=API_KEY=hush\nhush', '--docker-arg=--env=API_KEY=•••'],
    ['--header=Authorization: Bearer hush hush', '--header=Authorization: Bearer •••'],
    [' --token=hush hush', ' --token=•••'],
    ['--header="Authorization: Bearer hush hush"', '--header="Authorization: Bearer •••"'],
    ["--header='H: Authorization: Bearer hush hush'", "--header='H: Authorization: Bearer •••'"],
    ['--header="Authorization: Bearer hush" hush', '--header="Authorization: Bearer •••'],
    ['--header="Authorization: Bearer hush hush', '--header="Authorization: Bearer •••'],
    ['-e API_KEY=hush hush', '-e API_KEY=•••'],
    ['-e "API_KEY = hush hush"', '-e "API_KEY = •••"'],
    ['--env=FOO=1,API_KEY=hush hush', '--env=FOO=•••'],
    ['--env=FOO=a b, BAR, auth.token = hush hush', '--env=FOO=•••'],
    [`--env=ENCRYPTION_KEY=${PADDED_KEY},API_KEY=hush hush`, '--env=ENCRYPTION_KEY=•••'],
    ['H: Authorization: Bearer hush hush', 'H: Authorization: Bearer •••'],
    ['H: X-Api-Key: hush hush', 'H: X-Api-Key: •••'],
    ['--set=auth.token=hush hush', '--set=auth.token=•••'],
    ['--set=db.key=hush hush', '--set=db.key=•••'],
    ['--env=API_KEY = hush hush', '--env=API_KEY = •••'],
    ['--set=servers[0].token=hush hush', '--set=servers[0].token=•••'],
    ['servers[0].token=hush hush', 'servers[0].token=•••'],
    ['--servers[0].token=hush hush', '--servers[0].token=•••'],
    ['--set=env[KEY]=hush hush', '--set=env[KEY]=•••'],
    ['--set=FOO=1,servers[0].token=hush hush', '--set=FOO=•••'],
    ['--set=servers[0].name=a,servers[0].token=hush hush', '--set=servers[0].name=•••'],
    ['--set.env=API_KEY=hush hush', '--set.env=API_KEY=•••'],
  ])('loses everything after a secret name: %j', (arg, expected) => {
    expect(redactArgs(['run', arg, 'ok'])).toEqual(['run', expected, 'ok']);
    const servers = mcpServersFrom({ a: { command: 'npx', args: [arg] }, b: { command: ['npx', arg] } }, { scope: 'user', sourcePath: '/h' });
    expect(servers.map((s) => s.args)).toEqual([[expected], [expected]]);
  });

  it.each([
    '--header=" Authorization: Bearer hush hush"',
    '--env=FOO,API_KEY=hush hush',
    'FOO,API_KEY=hush hush',
    'FOO,servers[0].token=hush hush',
    'servers[0],servers[1].token=hush hush',
    '--spring.datasource.dsn=a1b2c3d4e5f6g7h8i9j0',
  ])('leaves no part of the secret in %j', (arg) => {
    expect(redactArgs([arg]).join()).not.toMatch(/hush|a1b2|9j0/);
  });

  it.each([
    '-phunter2 --token=x',
    '-uroot -phunter2 --password=x',
    '-phunter2 -e API_KEY=hush hush',
    '-pS3cr.t=9x',
    '-pS3cr[0]=9x',
    '-pS3cr[0].t=9x',
    '-pS3cr[0]=9x hush',
  ])(
    'hides a password glued to -p, whatever follows it: %j',
    (arg) => {
      const [out] = redactArgs([arg]);
      expect(out).toContain('-p•••');
      expect(out).not.toMatch(/hunter2|S3cr|9x|hush/);
    },
  );

  it.each([
    ['run --token hush now', 'run --token ••• now'],
    ['run --auth.token hush now', 'run --auth.token ••• now'],
    ['run --api-key=hush now', 'run --api-key=••• now'],
    ['ENCRYPTION_KEY=gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789ab-_cd= API_TOKEN=abc node server.js', 'ENCRYPTION_KEY=••• API_TOKEN=••• node server.js'],
    ['--env=ENCRYPTION_KEY=gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789ab-_cd= API_TOKEN=abc node', '--env=ENCRYPTION_KEY=••• API_TOKEN=••• node'],
  ])('keeps the harmless words of a shell line: %j', (arg, expected) => {
    expect(redactArgs(['-c', arg])).toEqual(['-c', expected]);
  });

  it.each([
    'two words',
    '--title=hello big world',
    ' --title=hello big world',
    '--filter=status: open issues',
    'Accept: text/plain, text/html',
    "echo it's done",
    '-m http.server 8000',
    '--port = 80 or more',
    '--note=Reminder: buy milk, eggs: two',
  ])('stays readable without a secret: %j', (arg) => {
    expect(redactArgs([arg])).toEqual([arg]);
  });
});

describe('dotted names, padded flags and base64 values', () => {
  it.each([
    [['--auth.token', 'hush hush'], ['--auth.token', '•••']],
    [['--db.key', 'hush'], ['--db.key', '•••']],
    [['--set=auth.token=hush'], ['--set=auth.token=•••']],
    [['--auth.token=hush'], ['--auth.token=•••']],
    [[' --token', 'hush hush'], [' --token', '•••']],
    [['" --token"', 'hush hush'], ['" --token"', '•••']],
    [[`--data=${PADDED_KEY}`], ['--data=•••']],
    [[`--data="${PADDED_KEY}"`], ['--data="•••"']],
    [['--data=q83vEjRWeJCrze8SNFZ4kA=='], ['--data=•••']],
    [['--data=q83v/jRWeJCr+e8SNFZ4kA=='], ['--data=•••']],
    [['--set=servers[0].token=hush'], ['--set=servers[0].token=•••']],
    [['servers[0].token=hush'], ['servers[0].token=•••']],
    [['--servers[0].token=hush'], ['--servers[0].token=•••']],
    [['--servers[0].token', 'hush'], ['--servers[0].token', '•••']],
    [['servers[0][1].token=hush'], ['servers[0][1].token=•••']],
    [['env[KEY]=hush'], ['env[KEY]=•••']],
    [['--env[KEY]=hush'], ['--env[KEY]=•••']],
    [['--env[KEY]', 'hush'], ['--env[KEY]', '•••']],
    [[`--set=env["KEY"]=hush`], [`--set=env["KEY"]=•••`]],
    [['--set.env=API_KEY=hush'], ['--set.env=API_KEY=•••']],
    [['--set.env="API_KEY=hush"'], ['--set.env="API_KEY=•••"']],
    [['--set.env=servers[0].token=hush'], ['--set.env=servers[0].token=•••']],
    [['--set[0]=API_KEY=hush'], ['--set[0]=API_KEY=•••']],
  ])('hides the secret of %j and keeps its name', (args, expected) => {
    expect(redactArgs(['run', ...args, 'ok'])).toEqual(['run', ...expected, 'ok']);
  });

  it('keeps a dotted flag without a secret name, and its value', () => {
    const args = ['--log.level', 'debug', '--log.level=debug', '--monkey.name', 'x', '--log[0].level=debug', '--log[0].level', 'debug'];
    expect(redactArgs(args)).toEqual(args);
  });

  it.each([
    '--spring.datasource.dsn=a1b2c3d4e5f6g7=h8i9j0k1l2',
    '--a.b=a1b2c3d4e5f6g7h8i9j0==',
    '--a[0]=a1b2c3d4e5f6g7==a1b2c3d4e5f6g7',
  ])('shows nothing of a credential that holds a "=": %s', (arg) => {
    for (const out of [...redactArgs([arg]), redactCommandLine(`run ${arg} now`)]) expect(out).not.toMatch(/a1b2|g7|h8i9|j0/);
  });

  it.each(['--srv.url', '--srv[0].url'])('keeps a URL in %s, without its query and credentials', (flag) => {
    expect(redactArgs([`${flag}=https://me:hunter2pw@h.test/v1/mcp?t=hunter2pw`])).toEqual([`${flag}=https://h.test/v1/mcp`]);
  });

  it.each([
    [`--a[${SECRET}]=1`],
    [`a[${SECRET}]=1`],
    [`--set=a[${SECRET}]=1`],
    [`--a[${SECRET}]`, '1'],
    [`--a[${SECRET}].token=1`],
    [`a[${SECRET}].token=two words`],
    [`--a["${SECRET}"]=two words`],
    [`--set=b=1,a[${SECRET}].token=two words`],
  ])('hides a credential used as an index: %j', (...args) => {
    expect(redactArgs(args).join(' ')).not.toContain(SECRET);
    expect(redactCommandLine(args.join(' '))).not.toContain(SECRET);
  });
});

describe('Python requirement pins', () => {
  it.each(['mcp-server-git==1.2.3', 'pkg[cli]==2.0.0rc1', 'pkg[a,b]==1.0.post2', 'zope.interface==7.0', '"pkg==1.2.3"'])(
    'keeps %s',
    (pin) => {
      expect(redactArgs(['--from', pin, 'bin'])).toEqual(['--from', pin, 'bin']);
      expect(redactArgs([`--from=${pin}`])).toEqual([`--from=${pin}`]);
      expect(redactArgs([`--set.from=${pin}`])).toEqual([`--set.from=${pin}`]);
      expect(redactCommandLine(`uvx ${pin} --stdio`)).toBe(`uvx ${pin} --stdio`);
    },
  );

  it.each(['mcp[cli]==1.2.*', 'pkg[cli]==1.0,<2', 'torch[x]==2.0+cpu', 'pkg[cli]===1.0'])('keeps %s, a pin with extras', (pin) => {
    expect(redactArgs(['--from', pin, `--from=${pin}`])).toEqual(['--from', pin, `--from=${pin}`]);
  });

  it('keeps a pin whose extra has a secret name, in one argument with its flag', () => {
    expect(redactArgs(['--from mcp[auth]==1.2.0 bin'])).toEqual(['--from mcp[auth]==1.2.0 bin']);
  });

  it.each([
    ['token==48151623', '48151623'],
    ['api_key==48151623.2', '48151623'],
    ['API-KEY==48151623', '48151623'],
    ['password==48151623', '48151623'],
    ['db_password==48151623', '48151623'],
    ['FOO=48151623.2.3', '48151623'],
    ['pkg==sk-live-abcdef123456', 'abcdef123456'],
    ['pkg==1.2.3;evil', 'evil'],
    ['pkg==1.2.3-hunter2pw', 'hunter2pw'],
    ['pkg==1.2.3=hunter2pw', 'hunter2pw'],
    [`pkg==${SECRET}`, SECRET],
    [`pkg==1.2.3+${SECRET}`, SECRET],
    [`9${SECRET}==1`, SECRET],
    [`pkg[${SECRET}]==1`, SECRET],
    ['api_key[x]==4815hunter2pw', 'hunter2pw'],
    ['servers[0].token==hunter2pw', 'hunter2pw'],
    ['servers[0].token==4815hunter2pw', 'hunter2pw'],
  ])('still redacts %s', (token, secret) => {
    const outputs = [token, `"${token}"`, `'${token}'`].flatMap((t) => [
      ...redactArgs(['run', t]),
      ...redactArgs([`--from=${t}`]),
      ...redactArgs([`--set.from=${t}`]),
      redactCommandLine(`uvx ${t} --stdio`),
    ]);
    expect(outputs.filter((o) => o.includes(secret))).toEqual([]);
  });

  it('redacts a quoted token that only starts like a pin', () => {
    expect(redactCommandLine('uvx "pkg==1.2.3 hunter2pw"')).not.toContain('hunter2pw');
    expect(redactArgs(['"pkg==1.2.3 hunter2pw"']).join()).not.toContain('hunter2pw');
  });

  it('redacts a pin that is the value of a secret flag', () => {
    expect(redactArgs(['--token', 'pkg==1.2.3'])).toEqual(['--token', '•••']);
    expect(redactArgs(['--token=pkg==1.2.3'])).toEqual(['--token=•••']);
  });
});

describe('redactCommandLine', () => {
  it.each([
    `curl -H "Authorization: Bearer ${SECRET}" https://hooks.example.com/x`,
    `curl -H 'X-Api-Key: ${SECRET}' https://example.com`,
    `TOKEN=${SECRET} ./notify.sh`,
    `GH_TOKEN="${SECRET} more" gh pr view`,
    `notify --token ${SECRET} --quiet`,
    `notify --secret="${SECRET}"`,
    `curl https://hooks.slack.com/services/T0ABC123/B0DEF456/${SECRET}`,
  ])('drops the secret from %s', (cmd) => {
    expect(redactCommandLine(cmd)).not.toContain(SECRET);
  });

  it('keeps the header readable around a redacted bearer token', () => {
    expect(redactCommandLine(`curl -H "Authorization: Bearer ${SECRET}"`)).toBe('curl -H "Authorization: Bearer •••"');
  });

  it('keeps a plugin hook command and its spacing intact', () => {
    const cmd = '${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.sh  Stop';
    expect(redactCommandLine(cmd)).toBe(cmd);
  });

  it('survives an unbalanced quote without dropping text', () => {
    expect(redactCommandLine(`echo it's done`)).toBe(`echo it's done`);
  });
});

describe('sanitizeUrl', () => {
  it('keeps scheme, host, and path only', () => {
    expect(sanitizeUrl('https://u:p@mcp.example.com:8443/v1/mcp?token=abc#frag')).toBe(
      'https://mcp.example.com:8443/v1/mcp',
    );
  });

  it('redacts a token carried as a path segment', () => {
    expect(sanitizeUrl(`https://mcp.zapier.com/api/mcp/s/${SECRET}/mcp`)).not.toContain(SECRET);
  });

  it('survives a malformed percent escape', () => {
    expect(sanitizeUrl('https://h.example.com/%zz%/a%E0%A4%A')).toMatch(/^https:\/\/h\.example\.com\//);
  });

  it('is undefined for a non-URL', () => {
    expect(sanitizeUrl('not a url')).toBeUndefined();
  });
});

describe('mcpServersFrom', () => {
  const src = { scope: 'user' as const, sourcePath: '/h/.claude.json' };

  it('keeps env/header key names, never values, across every alias', () => {
    const servers = mcpServersFrom(
      {
        a: { command: 'npx', args: ['-y', 'pkg'], env: { API_TOKEN: SECRET } },
        b: { type: 'http', url: 'https://x.example.com/mcp', headers: { Authorization: `Bearer ${SECRET}` } },
        c: { url: 'https://y.example.com/mcp', http_headers: { 'X-Key': SECRET }, env_http_headers: { 'X-Other': 'VAR' } },
        d: { type: 'local', command: ['bunx', 'srv', '--api-key', SECRET], environment: { KEY: SECRET } },
        e: { type: 'remote', url: 'https://z.example.com', oauth: { clientSecret: SECRET }, bearerToken: SECRET },
      },
      src,
    );
    expect(JSON.stringify(servers)).not.toContain(SECRET);
    expect(servers.find((s) => s.name === 'a')?.envKeys).toEqual(['API_TOKEN']);
    expect(servers.find((s) => s.name === 'c')?.headerKeys).toEqual(['X-Key', 'X-Other']);
    expect(servers.find((s) => s.name === 'd')).toMatchObject({ transport: 'stdio', command: 'bunx', envKeys: ['KEY'] });
  });

  it('marks a disabled server and tolerates junk entries', () => {
    const servers = mcpServersFrom({ off: { command: 'x', enabled: false }, junk: 'nope', arr: [] }, src);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: 'off', enabled: false });
  });
});

describe('hook parsers', () => {
  const src = { scope: 'user' as const, sourcePath: '/h/settings.json' };

  it('skips non-list event keys such as Codex hooks.state', () => {
    const hooks = claudeStyleHooks(
      {
        state: { 'x:hooks.json:stop:0:0': { trusted_hash: 'abc' } },
        Stop: [{ hooks: [{ type: 'command', command: `TOKEN=${SECRET} ./stop.sh`, timeout: 10 }] }],
      },
      src,
    );
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ event: 'Stop', type: 'command', timeoutSec: 10 });
    expect(JSON.stringify(hooks)).not.toContain(SECRET);
  });

  it('reads Copilot camelCase hooks without their env or headers', () => {
    const hooks = copilotHooks(
      {
        version: 1,
        hooks: {
          preToolUse: [{ type: 'command', bash: './check.sh', env: { K: SECRET }, timeoutSec: 5 }],
          sessionEnd: [{ type: 'http', url: `https://h.example.com/end?sig=${SECRET}`, headers: { A: SECRET } }],
        },
      },
      src,
    );
    expect(hooks.map((h) => h.event)).toEqual(['preToolUse', 'sessionEnd']);
    expect(JSON.stringify(hooks)).not.toContain(SECRET);
  });
});

describe('stripJsonc', () => {
  it('leaves commas inside strings alone', () => {
    expect(JSON.parse(stripJsonc('{"args":["a, ]","b,}",],}'))).toEqual({ args: ['a, ]', 'b,}'] });
  });

  it('drops comments and trailing commas but not URL slashes in strings', () => {
    const text = '{\n  // c\n  "url": "https://a.example.com/x", /* b */\n  "list": [1, 2,],\n}';
    expect(JSON.parse(stripJsonc(text))).toEqual({ url: 'https://a.example.com/x', list: [1, 2] });
  });
});

describe('text a repository made very long', () => {
  // Out of process, so redaction that never returns is a failure and not a hung test run.
  it('is redacted in linear time, whatever character it repeats', () => {
    const src = (rel: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/connectors/extensions', rel)).href);
    const script = `
      import { claudeStyleHooks } from ${src('hooks.ts')};
      import { mcpServersFrom } from ${src('mcp.ts')};
      const from = { scope: 'project', sourcePath: '/r/f.json' };
      const shown = new Set();
      const read = (text) => {
        const [hook] = claudeStyleHooks({ Stop: [{ hooks: [{ command: text }, { url: 'https://h.test/' + text }] }] }, from);
        const [server] = mcpServersFrom({ s: { command: text, args: [text, '--x', text], url: 'https://h.test/' + text } }, from);
        return [hook.command, server.command, ...server.args.filter((a) => a !== '--x')];
      };
      for (const c of ['a', 'A', '1', '-', '_', '.', '=', ':', '/', ' ', '+', '\\\\', 'a:', 'a ', '"', "'", '"a', '--a=', ' --a=', ', a: ', 'a.', 'a = ', '"a:', '[', 'a[', 'a[0]', ',a[0]', ' --a[0]=', 'a[0]: ']) {
        for (const text of read(c.repeat(Math.ceil(1024 * 1024 / c.length)))) shown.add(text);
        // As many words as fit in one file, each short enough to be shown.
        for (let i = 0; i < 16; i++) read(c.repeat(Math.floor(16 * 1024 / c.length)));
      }
      console.log(JSON.stringify([...shown]));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      timeout: 45_000,
      killSignal: 'SIGKILL',
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['•••']);
  }, 55_000);

  it.each(['"', "'"])('never throws on a command of nothing but %s, which would drop every other hook of the file', (quote) => {
    const stop = [{ hooks: [{ command: quote.repeat(16 * 1024) }, { command: './real.sh' }] }];
    const hooks = claudeStyleHooks({ Stop: stop }, { scope: 'project', sourcePath: '/r/settings.json' });
    expect(hooks.map((h) => h.command)).toContain('./real.sh');
    expect(redactArgs([quote.repeat(16 * 1024), 'ok'])).toContain('ok');
  });

  it.each([90, 101, 120, 5000])('hides the value after a secret name of %i characters', (n) => {
    for (const name of ['a'.repeat(n), 'a-'.repeat(n / 2)]) {
      const line = `${name}_token: hunter2pw`;
      for (const out of [redactCommandLine(line), redactCommandLine(`curl -H "${line}"`), ...redactArgs([line])]) {
        expect(out).not.toContain('hunter2pw');
        expect(out).toContain('_token: •••');
      }
    }
  });

  it.each([90, 101, 5000])('hides the value when the secret word is %i characters before the colon', (n) => {
    expect(redactCommandLine(`token_${'a'.repeat(n)}: hunter2pw`)).not.toContain('hunter2pw');
  });

  it.each(['1: token: hunter2pw', '5-token: hunter2pw'])('hides the value of %s', (line) => {
    for (const out of [redactCommandLine(line), ...redactArgs([line])]) expect(out).not.toContain('hunter2pw');
  });

  it('hides what is nested too deep to look into, and nothing at an ordinary depth', () => {
    const quoted = (n: number, text: string) => `${`"'`.repeat(n)}${text}${`'"`.repeat(n)}`;
    for (const secret of ['TOKEN=hunter2pw', '--token=hunter2pw', 'https://u:hunter2pw@h.test/x']) {
      for (const n of [1, 4, 5, 20, 2000]) expect(redactCommandLine(quoted(n, secret)), `${n}`).not.toContain('hunter2pw');
      expect(redactCommandLine('--a='.repeat(2000) + secret)).not.toContain('hunter2pw');
    }
    expect(redactCommandLine(`sh -c ${quoted(1, './run.sh')}`)).toBe(`sh -c ${quoted(1, './run.sh')}`);
  });

  it('is replaced whole over 16 KiB and shown up to that', () => {
    const line = 'run it '.repeat(3000);
    const limit = 16 * 1024;
    expect(redactCommandLine(line.slice(0, limit))).toBe(line.slice(0, limit));
    expect(redactCommandLine(line.slice(0, limit + 1))).toBe('•••');
    expect(redactArgs([line.slice(0, limit + 1), 'ok'])).toEqual(['•••', 'ok']);
  });

  it.each([1, 30, 31, 40, 200])('still hides URL credentials behind a glued prefix of %i characters', (n) => {
    for (const prefix of ['x'.repeat(n), `x${'1'.repeat(n - 1)}`, '1'.repeat(n), `${'x'.repeat(n)}_`, `${'x'.repeat(n)}=`]) {
      const url = `${prefix}https://user:hunter2pw@h.test/x`;
      for (const out of [redactCommandLine(`curl ${url}`), ...redactArgs([url, `--from=${url}`])]) {
        expect(out, prefix).not.toContain('hunter2pw');
      }
    }
  });
});
