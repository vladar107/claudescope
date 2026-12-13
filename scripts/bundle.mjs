#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(repoRoot, 'dist');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const serverPkg = JSON.parse(
  readFileSync(join(repoRoot, 'packages', 'server', 'package.json'), 'utf8'),
);

function run(args) {
  const res = spawnSync(npm, args, { cwd: repoRoot, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`✗ \`npm ${args.join(' ')}\` failed.`);
    process.exit(res.status ?? 1);
  }
}

console.log('› Cleaning dist/…');
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

console.log('› Building shared + web…');
run(['-w', '@claudescope/shared', 'run', 'build']);
run(['-w', '@claudescope/web', 'run', 'build']);

// Chunks must sit beside the entry points because modules resolve siblings via import.meta.url.
console.log('› Bundling server + CLI…');
const bundled = await build({
  entryPoints: {
    server: join(repoRoot, 'packages', 'server', 'src', 'index.ts'),
    cli: join(repoRoot, 'packages', 'server', 'src', 'cli.ts'),
  },
  outdir: distDir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  splitting: true,
  target: 'node22',
  external: ['@duckdb/node-api'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  define: { __CLAUDESCOPE_VERSION__: JSON.stringify(rootPkg.version) },
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __cr } from 'node:module';",
      'const require = __cr(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
  metafile: true,
});

const outputs = bundled.metafile.outputs;
const cliOut = Object.keys(outputs).find((f) => outputs[f].entryPoint?.endsWith('src/cli.ts'));
const eager = new Set();
const queue = [cliOut];
while (queue.length > 0) {
  const file = queue.pop();
  if (eager.has(file)) continue;
  eager.add(file);
  for (const imp of outputs[file].imports) {
    if (imp.kind === 'import-statement' && outputs[imp.path]) queue.push(imp.path);
  }
}
if (!Object.keys(outputs[cliOut].inputs).some((i) => i.endsWith('src/cli.ts'))) {
  console.error('✗ cli.ts moved into a shared chunk, so its entrypoint check never matches; nothing may import cli.ts.');
  process.exit(1);
}
const heavy = [...eager].filter(
  (f) =>
    outputs[f].imports.some((i) => i.kind === 'import-statement' && i.path === '@duckdb/node-api') ||
    Object.keys(outputs[f].inputs).some((i) => i.includes('@modelcontextprotocol')),
);
if (heavy.length > 0) {
  console.error(`✗ cli.js statically loads DuckDB or the MCP SDK via ${heavy.join(', ')}; import it lazily.`);
  process.exit(1);
}

console.log('› Copying web assets + pricing default + README…');
cpSync(join(repoRoot, 'packages', 'web', 'dist'), join(distDir, 'web'), { recursive: true });
cpSync(
  join(repoRoot, 'packages', 'server', 'pricing.json'),
  join(distDir, 'pricing.default.json'),
);
cpSync(join(repoRoot, 'README.md'), join(distDir, 'README.md'));

const pkg = {
  name: '@vladar107/claudescope',
  version: rootPkg.version,
  description: rootPkg.description,
  keywords: rootPkg.keywords,
  homepage: rootPkg.homepage,
  bugs: rootPkg.bugs,
  repository: rootPkg.repository,
  author: rootPkg.author,
  license: rootPkg.license ?? 'MIT',
  type: 'module',
  bin: { claudescope: 'cli.js' },
  files: ['*.js', 'web', 'pricing.default.json', 'README.md'],
  engines: rootPkg.engines,
  dependencies: {
    '@duckdb/node-api': serverPkg.dependencies['@duckdb/node-api'],
  },
};
writeFileSync(join(distDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

console.log(`✓ Assembled ${pkg.name}@${pkg.version} in dist/`);
console.log('  Test locally:  npm pack ./dist  &&  npm i -g ./vladar107-claudescope-' +
  pkg.version + '.tgz');
