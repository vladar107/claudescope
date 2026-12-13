import { memo, useState, type ReactNode } from 'react';
import { Code2, Eye } from 'lucide-react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useRenderingPreferences } from '../rendering/RenderingProvider.js';
import { CodeBlock } from './CodeBlock.js';
import { ClampedText } from './ClampedText.js';
import { MAX_MARKDOWN_CHARS } from './limits.js';
import { MermaidBlock } from './MermaidBlock.js';

export interface MarkdownProps {
  children: string;
  source?: string;
  markdown?: boolean;
  className?: string;
  forceExpand?: boolean;
  toggleable?: boolean;
  forceSource?: boolean;
}

function FencedCodeBlock({ code, lang }: { code: string; lang?: string }) {
  const { mermaidEnabled } = useRenderingPreferences();
  if (lang?.toLowerCase() === 'mermaid' && mermaidEnabled) {
    return <MermaidBlock code={code} />;
  }
  return <CodeBlock code={code} lang={lang} />;
}

const components: Components = {
  code({ className, children, ...rest }) {
    const text = String(children ?? '');
    const match = /language-([\w-]+)/.exec(className ?? '');
    const isBlock = match !== null || text.includes('\n');
    if (!isBlock) {
      return (
        <code className={className} {...rest}>
          {children}
        </code>
      );
    }
    const lang = match?.[1];
    return <FencedCodeBlock code={text.replace(/\n$/, '')} lang={lang} />;
  },
  pre({ children }) {
    return <>{children as ReactNode}</>;
  },
  a({ children, href, ...rest }) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
        {children}
      </a>
    );
  },
};

// Remote images would let a transcript trigger requests from the reader's browser.
function urlTransform(url: string, _key: string, node: { tagName?: string }): string {
  if (node.tagName === 'img') {
    if (/^data:image\//i.test(url)) return url;
    if (/^\/\//.test(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) return '';
    return url;
  }
  return defaultUrlTransform(url);
}

function MarkdownImpl({
  children,
  source = children,
  markdown = true,
  className,
  forceExpand = false,
  toggleable = false,
  forceSource = false,
}: MarkdownProps) {
  const { markdownEnabled } = useRenderingPreferences();
  const [parseAnyway, setParseAnyway] = useState(false);
  const [localRendered, setLocalRendered] = useState<boolean | null>(null);
  const cls = className ? `tv-md ${className}` : 'tv-md';

  if (!markdown) {
    return (
      <ClampedText
        className={`tv-pre ${className ?? ''}`.trim()}
        text={children}
        forceExpand={forceExpand}
      />
    );
  }

  const preferredRendered = toggleable ? (localRendered ?? markdownEnabled) : true;
  const rendered = preferredRendered && !forceSource;
  const body = !rendered ? (
    <ClampedText
      className={`tv-pre ${className ?? ''}`.trim()}
      text={source}
      forceExpand={forceExpand}
    />
  ) : children.length > MAX_MARKDOWN_CHARS && !parseAnyway ? (
    <div className={cls}>
      <ClampedText className="tv-pre" text={children} forceExpand={forceExpand} />
      <button type="button" className="tv-linkbtn tv-clamp-more" onClick={() => setParseAnyway(true)}>
        Render as markdown anyway
      </button>
    </div>
  ) : (
    <div className={cls}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform}>
        {children}
      </ReactMarkdown>
    </div>
  );

  if (!toggleable) return body;

  return (
    <div className={rendered ? 'tv-markdown-shell' : 'tv-markdown-shell is-source'}>
      <div className="tv-markdown-shell__toolbar" data-finder-ignore>
        <button
          type="button"
          className="tv-markdown-mode"
          disabled={forceSource}
          aria-pressed={!rendered}
          title={
            forceSource
              ? 'Source is shown for the active search match'
              : rendered
                ? 'Show Markdown source'
                : 'Render Markdown'
          }
          onClick={() => setLocalRendered(!rendered)}
        >
          {rendered ? <Code2 size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
          {forceSource ? 'Source (search)' : rendered ? 'Source' : 'Rendered'}
        </button>
      </div>
      {body}
    </div>
  );
}

export const Markdown = memo(MarkdownImpl);
