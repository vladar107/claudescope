export type WikiSegment = { kind: 'text'; text: string } | { kind: 'link'; name: string };

const WIKI_LINK = /\[\[([^\]]+)\]\]/g;

export function splitWikiLinks(markdown: string): WikiSegment[] {
  const segments: WikiSegment[] = [];
  let lastIndex = 0;
  for (const match of markdown.matchAll(WIKI_LINK)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: 'text', text: markdown.slice(lastIndex, start) });
    }
    segments.push({ kind: 'link', name: (match[1] ?? '').trim() });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < markdown.length) {
    segments.push({ kind: 'text', text: markdown.slice(lastIndex) });
  }
  return segments.length > 0 ? segments : [{ kind: 'text', text: markdown }];
}

export function anchorId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `memory-${slug}`;
}
