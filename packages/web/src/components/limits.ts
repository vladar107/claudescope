export const MAX_TEXT_CHARS = 50_000;

export const MAX_MARKDOWN_CHARS = 100_000;

export const MAX_DIAGRAM_CHARS = 50_000;

export function clampCut(text: string, limit: number): number {
  const nl = text.lastIndexOf('\n', limit);
  return nl > limit / 2 ? nl : limit;
}

export function clampLabel(text: string): string {
  const bytes = text.length;
  const size =
    bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return `${size}, ~${lines.toLocaleString('en-US')} lines`;
}
