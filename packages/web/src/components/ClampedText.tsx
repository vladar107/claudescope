import { useState } from 'react';
import { MAX_TEXT_CHARS, clampCut, clampLabel } from './limits.js';

export interface ClampedTextProps {
  text: string;
  limit?: number;
  forceExpand?: boolean;
  className?: string;
  code?: boolean;
}

export function ClampedText({
  text,
  limit = MAX_TEXT_CHARS,
  forceExpand = false,
  className,
  code = false,
}: ClampedTextProps) {
  const [userExpanded, setUserExpanded] = useState(false);
  const expanded = userExpanded || forceExpand || text.length <= limit;
  const shown = expanded ? text : text.slice(0, clampCut(text, limit));

  return (
    <>
      <pre className={className}>{code ? <code>{shown}</code> : shown}</pre>
      {expanded ? null : (
        <button
          type="button"
          className="tv-linkbtn tv-clamp-more"
          onClick={() => setUserExpanded(true)}
        >
          Show all ({clampLabel(text)})
        </button>
      )}
    </>
  );
}
