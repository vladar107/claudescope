import { Fragment, useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { MemorySource } from '@claudescope/shared';
import { Markdown } from '../../components';
import { anchorId, splitWikiLinks } from './wiki.js';

function provenanceMeta(source: MemorySource): { label: string; modifier: string } {
  return source.provenance === 'user-authored'
    ? { label: 'Instruction file', modifier: 'tv-memory-chip--user' }
    : { label: 'Agent memory', modifier: 'tv-memory-chip--agent' };
}

export interface MemorySourceCardProps {
  source: MemorySource;
  knownNames: ReadonlySet<string>;
}

export function MemorySourceCard({ source, knownNames }: MemorySourceCardProps) {
  const { label: provenanceLabel, modifier } = provenanceMeta(source);

  const body = useMemo(
    () => renderBody(source.markdown, knownNames),
    [source.markdown, knownNames],
  );

  return (
    <article id={anchorId(source.title)} className="tv-card tv-memory-source">
      <header className="tv-memory-source__head">
        <span className={`tv-chip tv-memory-chip ${modifier}`}>{provenanceLabel}</span>
        {source.category ? (
          <span className="tv-chip tv-memory-chip tv-memory-chip--category">{source.category}</span>
        ) : null}
        <span className="tv-memory-source__title">{source.title}</span>
        {source.originSessionId ? (
          <Link
            to={`/sessions/${encodeURIComponent(source.originSessionId)}`}
            className="tv-memory-source__origin"
            title="Open the session that produced this fact"
          >
            origin →
          </Link>
        ) : null}
      </header>

      {source.description ? (
        <p className="tv-memory-source__desc tv-muted">{source.description}</p>
      ) : null}

      {source.empty ? (
        <p className="tv-muted">Empty scaffold — no memory recorded yet.</p>
      ) : (
        <div className="tv-memory-source__body">{body}</div>
      )}

      <footer className="tv-memory-source__foot tv-muted tv-mono">{source.sourcePath}</footer>
    </article>
  );
}

function renderBody(markdown: string, knownNames: ReadonlySet<string>): ReactNode {
  const segments = splitWikiLinks(markdown);
  if (segments.length === 1 && segments[0]?.kind === 'text') {
    return <Markdown>{markdown}</Markdown>;
  }

  return segments.map((seg, i) => {
    if (seg.kind === 'link' && knownNames.has(seg.name)) {
      return (
        <a key={i} href={`#${anchorId(seg.name)}`} className="tv-memory-source__wiki">
          {seg.name}
        </a>
      );
    }
    const text = seg.kind === 'link' ? `[[${seg.name}]]` : seg.text;
    return (
      <Fragment key={i}>
        <Markdown className="tv-memory-source__inline">{text}</Markdown>
      </Fragment>
    );
  });
}
