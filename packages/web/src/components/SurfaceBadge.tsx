export function surfaceLabel(value: string): string {
  if (value === 'cli') return 'CLI';
  if (value === 'claude-desktop') return 'Desktop';
  if (value === 'claude-vscode') return 'VS Code';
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
