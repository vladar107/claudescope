import { useState } from 'react';
import { Collapsible } from './Collapsible.js';
import { Markdown } from './Markdown.js';

export interface ThinkingBlockProps {
  thinking: string;
  defaultOpen?: boolean;
  forceOpen?: boolean;
}

export function ThinkingBlock({ thinking, defaultOpen = false, forceOpen = false }: ThinkingBlockProps) {
  const hasText = thinking.trim().length > 0;
  const [userOpen, setUserOpen] = useState(defaultOpen);
  return (
    <Collapsible
      className="tv-collapsible--thinking"
      open={userOpen || forceOpen}
      onToggle={setUserOpen}
      icon="💭"
      title="Thinking"
    >
      {hasText ? (
        <Markdown toggleable forceExpand={forceOpen} forceSource={forceOpen}>
          {thinking}
        </Markdown>
      ) : (
        <p className="tv-muted" style={{ fontStyle: 'italic', margin: 0 }}>
          Thinking content isn’t stored in the transcript (only a signature).
        </p>
      )}
    </Collapsible>
  );
}
