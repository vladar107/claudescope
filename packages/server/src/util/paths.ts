import { homedir } from 'node:os';

export function contractHome(p: string): string {
  const home = homedir();
  if (p === home) return '~';
  const boundary = p[home.length];
  if (p.startsWith(home) && (boundary === '/' || boundary === '\\')) {
    return `~${p.slice(home.length)}`;
  }
  return p;
}
