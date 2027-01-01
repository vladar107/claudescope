import { expect, it } from 'vitest';
import { surfaceLabel } from '../src/components/SurfaceBadge.tsx';

it.each([
  ['cli', 'CLI'],
  ['claude-desktop', 'Desktop'],
  ['claude-vscode', 'VS Code'],
  ['zed', 'Zed'],
  ['sdk-cli', 'SDK (cli)'],
  ['sdk-ts', 'SDK (ts)'],
  ['codex_exec', 'codex exec'],
  ['JetBrains.GoLand', 'GoLand'],
  ['Codex Desktop', 'Codex Desktop'],
  ['another-client', 'another-client'],
])('labels the client %s as %s', (surface, label) => {
  expect(surfaceLabel(surface)).toBe(label);
});
