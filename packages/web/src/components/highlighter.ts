import type { BundledLanguage, Highlighter, SpecialLanguage } from 'shiki';

const PRELOADED_LANGS = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'bash',
  'shell',
  'python',
  'sql',
  'html',
  'css',
  'yaml',
  'markdown',
  'diff',
  'rust',
  'go',
  'java',
  'toml',
] as const;

export type ResolvedTheme = 'light' | 'dark';
const THEMES = ['github-dark', 'github-light'] as const;

export function shikiThemeFor(theme: ResolvedTheme): string {
  return theme === 'light' ? 'github-light' : 'github-dark';
}

let highlighterPromise: Promise<Highlighter | null> | null = null;

export function getHighlighter(): Promise<Highlighter | null> {
  if (!highlighterPromise) {
    highlighterPromise = import('shiki')
      .then(({ createHighlighter }) =>
        createHighlighter({ themes: [...THEMES], langs: [...PRELOADED_LANGS] }),
      )
      .catch(() => null);
  }
  return highlighterPromise;
}

function normalizeLang(lang: string | undefined): string {
  if (!lang) return 'text';
  const l = lang.toLowerCase();
  const alias: Record<string, string> = {
    ts: 'typescript',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    sh: 'bash',
    zsh: 'bash',
    shell: 'bash',
    py: 'python',
    yml: 'yaml',
    md: 'markdown',
    rs: 'rust',
    golang: 'go',
    kt: 'kotlin',
    kts: 'kotlin',
    h: 'c',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    hh: 'cpp',
    cs: 'csharp',
    rb: 'ruby',
    m: 'objective-c',
    mm: 'objective-cpp',
    pl: 'perl',
    ex: 'elixir',
    exs: 'elixir',
    erl: 'erlang',
    hs: 'haskell',
    gradle: 'groovy',
    gql: 'graphql',
  };
  return alias[l] ?? l;
}

const langLoads = new Map<string, Promise<unknown>>();

export async function resolveLang(lang: string | undefined): Promise<string> {
  const hl = await getHighlighter();
  if (!hl) return 'text';
  const id = normalizeLang(lang);
  if (id === 'text' || id === 'txt' || id === 'plaintext') return 'text';
  if (hl.getLoadedLanguages().includes(id)) return id;
  try {
    const { bundledLanguages } = await import('shiki');
    if (!(id in bundledLanguages)) return 'text';
    let load = langLoads.get(id);
    if (!load) {
      load = hl.loadLanguage(id as BundledLanguage).catch(() => {});
      langLoads.set(id, load);
    }
    await load;
    return hl.getLoadedLanguages().includes(id) ? id : 'text';
  } catch {
    return 'text';
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function highlightLines(
  code: string,
  lang: string | undefined,
  theme: ResolvedTheme = 'dark',
): Promise<string[] | null> {
  const hl = await getHighlighter();
  if (!hl) return null;
  try {
    const resolved = (await resolveLang(lang)) as BundledLanguage | SpecialLanguage;
    const { tokens } = hl.codeToTokens(code, { lang: resolved, theme: shikiThemeFor(theme) });
    return tokens.map((line) =>
      line
        .map((t) => `<span style="color:${t.color ?? 'inherit'}">${escapeHtml(t.content)}</span>`)
        .join(''),
    );
  } catch {
    return null;
  }
}
