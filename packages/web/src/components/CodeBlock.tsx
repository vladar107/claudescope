import { useEffect, useState } from 'react';
import { useTheme } from '../theme/ThemeProvider.js';
import { getHighlighter, resolveLang, shikiThemeFor } from './highlighter.js';

export interface CodeBlockProps {
  code: string;
  lang?: string;
}

export function CodeBlock({ code, lang }: CodeBlockProps) {
  const [html, setHtml] = useState<string | null>(null);
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    Promise.all([getHighlighter(), resolveLang(lang)])
      .then(([hl, resolved]) => {
        if (cancelled || !hl) return;
        const out = hl.codeToHtml(code, { lang: resolved, theme: shikiThemeFor(resolvedTheme) });
        if (!cancelled) setHtml(out);
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [code, lang, resolvedTheme]);

  if (html) {
    return <div className="tv-shiki" dangerouslySetInnerHTML={{ __html: html }} />;
  }

  return (
    <pre>
      <code>{code}</code>
    </pre>
  );
}
