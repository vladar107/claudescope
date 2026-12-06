#!/usr/bin/env node
/**
 * Assemble the publishable single-package artifact under `dist/`.
 *
 * The repo is a monorepo of three private workspaces, but we ship ONE public
 * package (@vladar107/claudescope). This script bundles the server (with the
 * shared lib inlined) into a single file, copies the built web assets and the
 * default pricing template alongside it, and writes a self-contained
 * package.json. The only runtime dependency left external is the native DuckDB
 * client, which npm installs from its own prebuilt binaries.
 *
 *   node scripts/bundle.mjs        # build web + shared, bundle, assemble dist/
 *
 * Test the result locally:
 *   npm pack ./dist                # -> vladar107-claudescope-<version>.tgz
 *   npm i -g ./vladar107-claudescope-<version>.tgz
 *   claudescope                    # serves http://localhost:4317
 */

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

/** Run an npm script in the repo, failing the build if it errors. */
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

// The shared lib must be built first so esbuild can resolve and inline it; the
// web build produces the static assets we serve.
console.log('› Building shared + web…');
run(['-w', '@claudescope/shared', 'run', 'build']);
run(['-w', '@claudescope/web', 'run', 'build']);

// Bundle two entrypoints: the server (the long-lived daemon) and the CLI (the
// package bin that supervises it). `cli` → cli.js, `server` → server.js. The
// native DuckDB client stays external on both.
//
// Code splitting keeps a CLI query from loading what only other commands use:
// in a single file, esbuild hoists the external DuckDB import to the top, so
// every CLI call would load the native addon and evaluate the MCP SDK. Chunks
// land beside the entries (no subfolder) because config.ts, daemon.ts and
// install-method.ts resolve sibling files from their own import.meta.url.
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
  // Ship a compact, non-source-mapped bundle: smaller, and it doesn't expose
  // readable source. No .map files are emitted (sourcemap defaults off; set
  // here for intent), and license/banner comments from deps are stripped.
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  // Bake the real package version into the bundle so APP_VERSION (banner +
  // CLI update check) always matches what was published.
  define: { __CLAUDESCOPE_VERSION__: JSON.stringify(rootPkg.version) },
  // Shebang so the CLI bundle doubles as the bin, plus a createRequire shim:
  // several runtime deps (fastify/avvio) are CommonJS and call require()
  // internally. In an ESM bundle esbuild's require shim throws unless a real
  // `require` exists in scope, so we define one. (__dirname/__filename are not
  // injected here — each entry module derives its own from import.meta.url, and
  // a banner declaration would collide with that.)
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

// A static import of the connectors or the MCP server from cli.ts would pull
// DuckDB and the MCP SDK back into every CLI call, so fail the bundle on it.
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
// Ship the README so it renders on the npm package page.
cpSync(join(repoRoot, 'README.md'), join(distDir, 'README.md'));

// A self-contained manifest for the published package. Metadata is sourced from
// the root package.json (single source of truth); the only runtime dependency
// is the native DuckDB client — everything else is inlined by the bundle.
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
