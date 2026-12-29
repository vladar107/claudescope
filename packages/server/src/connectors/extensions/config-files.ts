import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return dropTrailingCommas(out);
}

function dropTrailingCommas(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === ',') {
      let k = i + 1;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      if (text[k] !== '}' && text[k] !== ']') out += c;
    } else {
      out += c;
    }
  }
  return out;
}

const MAX_REPO_CONFIG_BYTES = 1024 * 1024;

// A repository can commit a config path as a link to a device or a FIFO, where a read never returns.
export function isReadableRepoConfig(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && st.size <= MAX_REPO_CONFIG_BYTES;
  } catch {
    return false;
  }
}

const HEAD_BYTES = 16 * 1024;

// Enough for frontmatter. A repository can link hundreds of names to one large file, so its whole text is never read.
export function readHead(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.toString('utf8', 0, readSync(fd, head, 0, HEAD_BYTES, 0));
  } finally {
    closeSync(fd);
  }
}

export function readJsonFile(path: string): unknown {
  try {
    const raw = readFileSync(path, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      return JSON.parse(stripJsonc(raw));
    }
  } catch {
    return undefined;
  }
}

export function readTomlFile(path: string): unknown {
  try {
    return parseToml(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export function filesIn(dir: string, ext: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(ext) && !d.name.startsWith('.'))
      .map((d) => join(dir, d.name))
      .sort();
  } catch {
    return [];
  }
}

// Unlike filesIn, a link to a file counts: a repository can commit one, and the agent follows it.
export function repoFilesIn(dir: string, ext: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(ext) && !name.startsWith('.'))
      .map((name) => join(dir, name))
      .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
      .sort();
  } catch {
    return [];
  }
}

export function repoConfigsIn(dir: string, ext: string): string[] {
  return repoFilesIn(dir, ext).filter(isReadableRepoConfig);
}

export function subdirsOf(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Unlike subdirsOf, a link to a directory and a name that starts with a dot count.
export function linkedSubdirsOf(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => isDirectory(join(dir, name)))
      .sort();
  } catch {
    return [];
  }
}
