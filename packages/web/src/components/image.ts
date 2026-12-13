function safeImageUrl(url: string): string | null {
  if (/^data:image\//i.test(url)) return url;
  if (/^\/\//.test(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  return url;
}

function isImageMediaType(mediaType: string): boolean {
  return /^image\/[a-z0-9][a-z0-9.+-]*$/i.test(mediaType);
}

export function extractImage(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const block = value as { type?: string; source?: unknown };
  if (block.type !== 'image' || !block.source || typeof block.source !== 'object') return null;
  const source = block.source as {
    type?: string;
    media_type?: string;
    data?: string;
    url?: string;
  };
  if (source.type === 'url' && source.url) return safeImageUrl(source.url);
  if (source.type === 'base64' && source.data && source.media_type) {
    if (!isImageMediaType(source.media_type)) return null;
    return `data:${source.media_type};base64,${source.data}`;
  }
  return null;
}
