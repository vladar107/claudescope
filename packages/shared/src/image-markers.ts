import type { ThreadBlock } from './thread.js';

// A path can hold a pair of brackets, as in `/app/[id]/page.png`.
const IMAGE_MARKER_RE = /\[Image(?:\s+#\d+|:(?:[^[\]]|\[[^[\]]*\])*)\]/g;

export function stripImageMarkers(text: string): string {
  return text.replace(IMAGE_MARKER_RE, '').trim();
}

export function imageSourceMarkers(text: string): string[] {
  return (text.match(IMAGE_MARKER_RE) ?? []).filter((m) => m.startsWith('[Image: source:'));
}

export function hasRenderableContent(blocks: ThreadBlock[]): boolean {
  return blocks.some((b) => {
    if (b.kind === 'text') return stripImageMarkers(b.text).length > 0;
    return true;
  });
}
