import type { CheckedPackage, InstalledMcpServer, UncheckableReason } from '@claudescope/shared';
import { REDACTED } from '../../../connectors/extensions/redact.js';

export type McpPackage = { package: CheckedPackage } | { reason: UncheckableReason };

interface Runner {
  words: string[];
  ecosystem: CheckedPackage['ecosystem'];
  // npm reads its own flags after the package too, until a literal `--`.
  flagsAfterPackage?: boolean;
}

const RUNNERS: Runner[] = [
  { words: ['npx'], ecosystem: 'npm' },
  { words: ['bunx'], ecosystem: 'npm' },
  { words: ['pnpx'], ecosystem: 'npm' },
  { words: ['pnpm', 'dlx'], ecosystem: 'npm' },
  { words: ['yarn', 'dlx'], ecosystem: 'npm' },
  { words: ['npm', 'exec'], ecosystem: 'npm', flagsAfterPackage: true },
  { words: ['bun', 'x'], ecosystem: 'npm' },
  { words: ['uvx'], ecosystem: 'PyPI' },
  { words: ['uv', 'tool', 'run'], ecosystem: 'PyPI' },
  { words: ['pipx', 'run'], ecosystem: 'PyPI' },
];

interface FlagRules {
  ignored: Set<string>;
  skipValue: Set<string>;
  spec: Set<string>;
  registry: Set<string>;
}

const FLAGS: Record<CheckedPackage['ecosystem'], FlagRules> = {
  npm: {
    ignored: new Set(['-y', '--yes', '-q', '--quiet', '--silent', '--no', '--no-install', '--offline', '--prefer-offline', '--']),
    skipValue: new Set(),
    spec: new Set(['--package']),
    registry: new Set(['--registry']),
  },
  PyPI: {
    ignored: new Set(['-q', '--quiet', '--offline', '--no-cache', '--isolated', '--refresh', '--']),
    skipValue: new Set(['-p', '--python']),
    spec: new Set(['--from', '--spec']),
    registry: new Set(['-i', '--index-url', '--index', '--default-index', '--extra-index-url', '-f', '--find-links']),
  },
};

// Naming the public registry is the default spelled out.
const PUBLIC_REGISTRY: Record<CheckedPackage['ecosystem'], RegExp> = {
  npm: /^https:\/\/registry\.npmjs\.org\/?$/,
  PyPI: /^https:\/\/pypi\.org\/simple\/?$/,
};

const REGISTRY_ENV = /registry|^npm_config_(user|global)config$|^(uv|pip)_(config_file|.*(index|find_links))/i;

const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const PYPI_NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
// `name@npm:other`, `name@github:o/r`, `name@https://…`: the part after `@` is another source.
const NOT_A_VERSION = /[:/\\]/;
const PEP440 = /^\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?$/;

const baseName = (command: string): string =>
  command
    .split(/[\\/]/)
    .at(-1)!
    .toLowerCase()
    .replace(/\.(cmd|exe|bat|ps1)$/, '');

function npmPackage(spec: string): McpPackage {
  const at = spec.lastIndexOf('@');
  const name = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : '';
  if (!NPM_NAME.test(name) || NOT_A_VERSION.test(version)) return { reason: 'no-registry' };
  return { package: { ecosystem: 'npm', name, ...(SEMVER.test(version) ? { version } : {}) } };
}

function pypiPackage(spec: string): McpPackage {
  const m = /^([^\s\[=@<>!~;]+)(\[[^\]]*\])?(?:(==|@)(.+))?$/.exec(spec);
  if (!m || !PYPI_NAME.test(m[1]!)) {
    const named = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*(<|>|!|~|=)/.exec(spec);
    if (!named || !PYPI_NAME.test(named[1]!)) return { reason: 'no-registry' };
    return { package: { ecosystem: 'PyPI', name: pypiName(named[1]!) } };
  }
  const version = m[4] ?? '';
  if (NOT_A_VERSION.test(version)) return { reason: 'no-registry' };
  return {
    package: { ecosystem: 'PyPI', name: pypiName(m[1]!), ...(PEP440.test(version) ? { version } : {}) },
  };
}

// PEP 503: OSV stores the normalized project name.
const pypiName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

export function mcpPackageOf(
  server: Pick<InstalledMcpServer, 'transport' | 'command' | 'args' | 'url' | 'envKeys'>,
): McpPackage {
  if (!server.command) return { reason: server.url || server.transport !== 'stdio' ? 'remote' : 'no-registry' };

  const args = server.args ?? [];
  const findRunner = (tokens: string[]): Runner | undefined => {
    const head = baseName(tokens[0]!);
    return RUNNERS.find((r) => r.words[0] === head && r.words.slice(1).every((w, i) => tokens[i + 1] === w));
  };
  // The command may be a path with spaces, or hold the whole launch line.
  let tokens = [server.command.trim(), ...args];
  let runner = findRunner(tokens);
  if (!runner) {
    tokens = [...server.command.trim().split(/\s+/), ...args];
    runner = findRunner(tokens);
  }
  if (!runner) return { reason: 'no-registry' };
  if ((server.envKeys ?? []).some((k) => REGISTRY_ENV.test(k))) return { reason: 'custom-registry' };

  const rules = FLAGS[runner.ecosystem];
  const rest = tokens.slice(runner.words.length);
  let spec: string | undefined;
  let positional: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === '--') {
      positional ??= rest[i + 1];
      break;
    }
    if (!tok.startsWith('-')) {
      if (positional === undefined) positional = tok;
      if (!runner.flagsAfterPackage) break;
      continue;
    }
    const eq = tok.indexOf('=');
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    if (rules.registry.has(flag)) {
      const value = inline ?? rest[i + 1];
      if (!value || !PUBLIC_REGISTRY[runner.ecosystem].test(value)) return { reason: 'custom-registry' };
      if (inline === undefined) i++;
      continue;
    }
    if (rules.ignored.has(tok)) continue;
    if (rules.spec.has(flag)) {
      const value = inline ?? rest[++i];
      if (spec !== undefined || value === undefined) return { reason: 'unrecognized' };
      spec = value;
    } else if (rules.skipValue.has(flag)) {
      if (inline === undefined) i++;
    } else {
      // An unknown flag may take a value, and guessing would send that value as a package name.
      return { reason: 'unrecognized' };
    }
  }

  const chosen = spec ?? positional;
  if (!chosen) return { reason: 'unrecognized' };
  if (chosen.includes(REDACTED)) return { reason: 'unrecognized' };
  return runner.ecosystem === 'npm' ? npmPackage(chosen) : pypiPackage(chosen);
}

export const packageKey = (p: CheckedPackage): string => `${p.ecosystem}:${p.name}@${p.version ?? ''}`;
