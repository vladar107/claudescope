const CLIENT_LABELS = new Map([
  ['cli', 'CLI'],
  ['claude-desktop', 'Desktop'],
  ['claude-vscode', 'VS Code'],
  ['zed', 'Zed'],
  ['codex_exec', 'codex exec'],
]);

export function surfaceLabel(value: string): string {
  const label = CLIENT_LABELS.get(value);
  if (label) return label;
  if (value.startsWith('JetBrains.')) return value.slice('JetBrains.'.length);
  if (value.startsWith('sdk-')) return `SDK (${value.slice(4)})`;
  return value;
}

export function SurfaceBadge({ surface }: { surface?: string }) {
  if (!surface || surface === 'cli') return null;
  const label = surfaceLabel(surface);
  return (
    <span className="tv-chip" title={`Started from ${label === surface ? surface : `the ${label} client`}`}>
      {label}
    </span>
  );
}
