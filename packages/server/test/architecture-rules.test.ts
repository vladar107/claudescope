import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const work = mkdtempSync(join(tmpdir(), 'claudescope-archrules-'));
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

const { connectors } = await import('../src/connectors/registry.js');

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const AGENT_AGNOSTIC_DIRS = [join(serverRoot, 'src', 'data'), join(serverRoot, 'src', 'routes')];
const CAPABILITIES_FILE = join(serverRoot, 'src', 'data', 'agents', 'capabilities.ts');

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFilesUnder(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const ids = connectors.map((c) => c.id);
const idAlternation = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const ID_LITERAL = new RegExp(`(['"\`])(?:${idAlternation})\\1`);
const CONNECTOR_IMPORT = new RegExp(`connectors/(?:${idAlternation})/`);

function violations(): string[] {
  const found: string[] = [];
  for (const dir of AGENT_AGNOSTIC_DIRS) {
    for (const file of tsFilesUnder(dir)) {
      if (file === CAPABILITIES_FILE) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (ID_LITERAL.test(line) || CONNECTOR_IMPORT.test(line)) {
          found.push(`${relative(serverRoot, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
  }
  return found;
}

describe('connector boundary', () => {
  it('has connectors to check', () => {
    expect(ids.length).toBeGreaterThan(1);
  });

  it('names no agent in data/ or routes/', () => {
    expect(violations()).toEqual([]);
  });
});
