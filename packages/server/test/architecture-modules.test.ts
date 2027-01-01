import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const { connectors } = await import('../src/connectors/registry.js');

const SERVER_SRC = resolve(import.meta.dirname, '../src');
const WEB_SRC = resolve(import.meta.dirname, '../../web/src');
const SHARED_SRC = resolve(import.meta.dirname, '../../shared/src');
const AGENT_IDS = new Set(connectors.map((c) => c.id));

// Every domain folder of data/ and the domains it takes values from. A new entry is a decision, not
// a formality: it must not close a circle, and one that is no longer used must be deleted.
const DOMAIN_IMPORTS: Record<string, string[]> = {
  agents: [],
  analytics: ['agents', 'extensions', 'pricing', 'projects'],
  extensions: ['agents', 'projects'],
  indexing: ['agents', 'kept', 'pricing', 'projects', 'secrets', 'sessions'],
  insights: ['agents', 'analytics', 'extensions', 'pricing', 'secrets'],
  kept: [],
  live: ['agents', 'indexing', 'kept', 'sessions'],
  memory: ['projects'],
  pricing: [],
  projects: [],
  secrets: [],
  sessions: ['agents', 'analytics', 'kept', 'memory', 'pricing', 'projects', 'secrets'],
};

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

/** Each set of nodes that reach one another, as one sorted line. */
function cycles(next: Map<string, string[]>): string[] {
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
  const nodes = [...next.keys()];
  const reachable = new Map(nodes.map((id) => [id, reach(id)]));
  const groups = nodes
    .filter((node) => reachable.get(node)!.has(node))
    .map((node) => [...reachable.get(node)!].filter((id) => reachable.get(id)!.has(node)).sort().join(' <-> '));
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
    const next = modules.map((m) => [m.id, m.imports.filter((i) => !i.lazy).map((i) => i.target)] as const);
    expect(cycles(new Map(next))).toEqual([]);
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

const domainOf = (id: string): string | undefined => /^data\/([^/]+)\//.exec(id)?.[1];

describe('domains under data/', () => {
  it('hold every file, in the listed folders', () => {
    expect(inDir('data').filter((m) => !domainOf(m.id)).map((m) => m.id)).toEqual([]);
    expect([...new Set(inDir('data').map((m) => domainOf(m.id)))].sort()).toEqual(Object.keys(DOMAIN_IMPORTS).sort());
  });

  it('take values only from the domains listed for them', () => {
    const found = inDir('data').flatMap((m) => {
      const from = domainOf(m.id);
      return m.imports
        .map((i) => domainOf(i.target))
        .filter((to) => from && to && to !== from)
        .map((to) => `${from} -> ${to}`);
    });
    const listed = Object.entries(DOMAIN_IMPORTS).flatMap(([from, targets]) => targets.map((to) => `${from} -> ${to}`));
    expect([...new Set(found)].sort()).toEqual(listed.sort());
  });

  it('are listed without a circle', () => {
    expect(cycles(new Map(Object.entries(DOMAIN_IMPORTS)))).toEqual([]);
  });
});

function queriesDuckDb(m: Module): boolean {
  let found = m.imports.some(
    (i) => i.target === 'db/duckdb.ts' && i.names.some((n) => ['queryRows', 'getConnection', '*'].includes(n)),
  );
  visit(m.source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (/^(conn|connection)$/i.test(node.expression.expression.getText())) found = true;
  });
  return found;
}

describe('route files', () => {
  it('never query DuckDB', () => {
    // Proves the check still recognises a query, now that no route has one.
    expect(inDir('data').filter(queriesDuckDb).length).toBeGreaterThan(0);
    expect(inDir('routes').filter(queriesDuckDb).map((m) => m.id)).toEqual([]);
  });

  // routes/index.ts registers the others.
  it('never import each other', () => {
    const found = inDir('routes')
      .filter((m) => m.id !== 'routes/index.ts')
      .flatMap((m) => m.imports.filter((i) => i.target.startsWith('routes/')).map((i) => `${m.id} -> ${i.target}`));
    expect(found).toEqual([]);
  });
});

describe('shared API contract', () => {
  it('is every file under api/, re-exported whole by an api.ts that holds nothing else', () => {
    const files = filesUnder(join(SHARED_SRC, 'api'), /\.ts$/).map((f) => relativeTo(SHARED_SRC, f));
    expect(files.length).toBeGreaterThan(0);
    const statements = parse(join(SHARED_SRC, 'api.ts')).statements.map((s) => s.getText());
    expect(statements.sort()).toEqual(files.map((f) => `export * from './${f.replace(/\.ts$/, '.js')}';`).sort());
  });
});

describe('web files', () => {
  it('name agents only in agents.ts', () => {
    const files = filesUnder(WEB_SRC, /\.(tsx?|css)$/);
    expect(files.length).toBeGreaterThan(50);
    const found = files.filter((f) => (f.endsWith('.css') ? cssNamesAgent(f) : agentIdsIn(parse(f)).length > 0));
    expect(found.map((f) => relativeTo(WEB_SRC, f))).toEqual(['agents.ts']);
  });
});
