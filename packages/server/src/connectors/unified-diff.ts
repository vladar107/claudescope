export interface Hunk {
  oldText: string;
  newText: string;
}

export function parseHunks(patch: string): Hunk[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const hunks: Hunk[] = [];
  let cur: { old: string[]; neu: string[] } | null = null;
  const flush = (): void => {
    if (cur) hunks.push({ oldText: cur.old.join('\n'), newText: cur.neu.join('\n') });
  };
  for (const line of lines) {
    if (line.startsWith('@@')) {
      flush();
      cur = { old: [], neu: [] };
      continue;
    }
    if (!cur) continue;
    const tag = line[0];
    const body = line.slice(1);
    if (tag === ' ') {
      cur.old.push(body);
      cur.neu.push(body);
    } else if (tag === '-') {
      cur.old.push(body);
    } else if (tag === '+') {
      cur.neu.push(body);
    }
  }
  flush();
  return hunks;
}
