import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const { connectors } = await import('../src/connectors/registry.js');

const SERVER_SRC = resolve(import.meta.dirname, '../src');
const WEB_SRC = resolve(import.meta.dirname, '../../web/src');
const AGENT_IDS = new Set(connectors.map((c) => c.id));

// The lists below hold what already breaks a rule. They may only shrink: a new entry means the
// code belongs elsewhere, and an entry that no longer occurs must be deleted here.

const ROUTES_THAT_QUERY = [
  'routes/analytics-activity.ts',
  'routes/analytics-agents.ts',
  'routes/analytics-digest.ts',
  'routes/analytics-errors.ts',
  'routes/analytics-impact.ts',
  'routes/analytics-insights.ts',
  'routes/analytics-sessions.ts',
  'routes/analytics-tools.ts',
  'routes/analytics.ts',
  'routes/live.ts',
  'routes/project-links.ts',
  'routes/projects.ts',
  'routes/search.ts',
  'routes/sessions.ts',
];

const ROUTES_THAT_IMPORT_ROUTES = [
  'routes/analytics-agents.ts -> routes/analytics-errors.ts',
  'routes/analytics-digest.ts -> routes/analytics-activity.ts',
  'routes/analytics-digest.ts -> routes/analytics-errors.ts',
  'routes/analytics-sessions.ts -> routes/projects.ts',
  'routes/live.ts -> routes/sessions.ts',
  'routes/search.ts -> routes/projects.ts',
  'routes/search.ts -> routes/snippet.ts',
  'routes/sessions.ts -> routes/projects.ts',
];

// The goal is a single file, the one that owns how an agent looks.
const WEB_FILES_THAT_NAME_AGENTS = [
  'components/AgentBadge.tsx',
  'pages/analytics/chart-common.tsx',
  'pages/browse/browse.css',
];

function filesUnder(dir: string, extensions: RegExp): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => extensions.test(f))
    .map((f) => join(dir, f))
    .sort();
}

const relativeTo = (root: string, file: string): string => relative(root, file).replaceAll('\\', '/');

interface ValueImport {
  target: string;
  names: string[];
  lazy: boolean;
}

interface Module {
  id: string;
  source: ts.SourceFile;
  imports: ValueImport[];
}

function visit(node: ts.Node, see: (node: ts.Node) => void): void {
  see(node);
  node.forEachChild((child) => visit(child, see));
}

const isText = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

/** Names a declaration brings in as values; undefined when all of it is types. */
function valueNames(node: ts.ImportDeclaration | ts.ExportDeclaration): string[] | undefined {
  const names: string[] = [];
  let bindings: ts.NamedImportBindings | ts.NamedExportBindings | undefined;
  if (ts.isImportDeclaration(node)) {
    if (!node.importClause) return [];
    if (node.importClause.isTypeOnly) return undefined;
    if (node.importClause.name) names.push('default');
    bindings = node.importClause.namedBindings;
  } else {
    if (node.isTypeOnly) return undefined;
    if (!node.exportClause) return ['*'];
    bindings = node.exportClause;
  }
  if (bindings && (ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings))) names.push('*');
  else for (const e of bindings?.elements ?? []) if (!e.isTypeOnly) names.push((e.propertyName ?? e.name).text);
  return names.length > 0 ? names : undefined;
}

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

const serverFiles = filesUnder(SERVER_SRC, /\.ts$/);
const known = new Set(serverFiles);

const modules: Module[] = serverFiles.map((file) => {
  const id = relativeTo(SERVER_SRC, file);
  const source = parse(file);
  const imports: ValueImport[] = [];
  const add = (specifier: string, names: string[], lazy: boolean): void => {
    if (!specifier.startsWith('.')) return;
    const target = resolve(dirname(file), specifier).replace(/\.js$/, '.ts');
    if (!known.has(target)) throw new Error(`${id} imports ${specifier}, which this test cannot resolve`);
    imports.push({ target: relativeTo(SERVER_SRC, target), names, lazy });
  };
  visit(source, (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && isText(node.moduleSpecifier)) {
      const names = valueNames(node);
      if (names) add(node.moduleSpecifier.text, names, false);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier && isText(specifier)) add(specifier.text, ['*'], true);
    }
  });
  return { id, source, imports };
});

const inDir = (dir: string): Module[] => modules.filter((m) => m.id.startsWith(`${dir}/`));

/** Each set of modules that reach one another, as one sorted line. */
function cycles(): string[] {
  const next = new Map(modules.map((m) => [m.id, m.imports.filter((i) => !i.lazy).map((i) => i.target)]));
  const reach = (from: string): Set<string> => {
    const seen = new Set<string>();
    const queue = [...next.get(from)!];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(...next.get(id)!);
    }
    return seen;
  };
  const reachable = new Map(modules.map((m) => [m.id, reach(m.id)]));
  const groups = modules
    .filter((m) => reachable.get(m.id)!.has(m.id))
    .map((m) => [...reachable.get(m.id)!].filter((id) => reachable.get(id)!.has(m.id)).sort().join(' <-> '));
  return [...new Set(groups)];
}

/** Whole string literals and object keys that are an agent id; prose that mentions one is fine. */
function agentIdsIn(source: ts.SourceFile): string[] {
  const found: string[] = [];
  visit(source, (node) => {
    const isKey = ts.isIdentifier(node) && isPropertyName(node);
    if ((isKey || isText(node)) && AGENT_IDS.has(node.text)) {
      found.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.text}`);
    }
  });
  return found;
}

function isPropertyName(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  );
}

function cssNamesAgent(file: string): boolean {
  const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // `.tv-agent--pi`, `--color-pi` or `[data-agent='pi']`, but never a word inside a longer name.
  return [...AGENT_IDS].some((id) => new RegExp(`(?:-|["'])${id}(?![\\w-])`).test(css));
}

describe('server modules', () => {
  it('are parsed with their imports', () => {
    expect(modules.length).toBeGreaterThan(100);
    expect(modules.find((m) => m.id === 'routes/index.ts')!.imports.length).toBeGreaterThan(10);
  });

  // Type-only imports are erased and a lazy import() runs after both modules loaded.
  it('form no value-import cycle', () => {
    expect(cycles()).toEqual([]);
  });

  it('under connectors/ take no value from data/ or routes/', () => {
    const found = inDir('connectors').flatMap((m) =>
      m.imports.filter((i) => /^(data|routes)\//.test(i.target)).map((i) => `${m.id} -> ${i.target}`),
    );
    expect(found).toEqual([]);
  });

  it('under agent/ and sync/ name no agent', () => {
    const found = [...inDir('agent'), ...inDir('sync')].flatMap((m) => agentIdsIn(m.source).map((hit) => `${m.id}:${hit}`));
    expect(found).toEqual([]);
  });
});

describe('route files', () => {
  it('query DuckDB only where they already did', () => {
    const queries = (m: Module): boolean => {
      let found = m.imports.some(
        (i) => i.target === 'db/duckdb.ts' && i.names.some((n) => ['queryRows', 'getConnection', '*'].includes(n)),
      );
      visit(m.source, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        if (/^(conn|connection)$/i.test(node.expression.expression.getText())) found = true;
      });
      return found;
    };
    expect(inDir('routes').filter(queries).map((m) => m.id)).toEqual(ROUTES_THAT_QUERY);
  });

  it('import each other only where they already did', () => {
    const found = inDir('routes')
      .filter((m) => m.id !== 'routes/index.ts')
      .flatMap((m) => m.imports.filter((i) => i.target.startsWith('routes/')).map((i) => `${m.id} -> ${i.target}`));
    expect([...new Set(found)].sort()).toEqual(ROUTES_THAT_IMPORT_ROUTES);
  });
});

describe('web files', () => {
  it('name agents only where they already did', () => {
    const files = filesUnder(WEB_SRC, /\.(tsx?|css)$/);
    expect(files.length).toBeGreaterThan(50);
    const found = files.filter((f) => (f.endsWith('.css') ? cssNamesAgent(f) : agentIdsIn(parse(f)).length > 0));
    expect(found.map((f) => relativeTo(WEB_SRC, f)).sort()).toEqual(WEB_FILES_THAT_NAME_AGENTS);
  });
});
