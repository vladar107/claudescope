import { memo } from 'react';
import {
  splitCodexSessionContext,
  type CodexSessionContext,
  type ThreadBlock,
  type ThreadItem,
} from '@claudescope/shared';
import {
  ClampedText,
  Collapsible,
  Markdown,
  ThinkingBlock,
  ToolBlock,
  extractImage,
} from '../../components';
import { stripCodexMemoryCitation, stripImageMarkers } from './text.js';

export const ThreadBlockView = memo(function ThreadBlockView({
  block,
  role,
  forceOpen = false,
}: {
  block: ThreadBlock;
  role: ThreadItem['role'];
  forceOpen?: boolean;
}) {
  switch (block.kind) {
    case 'text': {
      const context = role === 'user' ? splitCodexSessionContext(block.text) : null;
      if (context) {
        const prompt = stripImageMarkers(context.remainder);
        return (
          <>
            <CodexContextBlock value={context} forceOpen={forceOpen} />
            {prompt ? (
              <Markdown
                source={context.remainder}
                toggleable
                forceExpand={forceOpen}
                forceSource={forceOpen}
              >
                {prompt}
              </Markdown>
            ) : null}
          </>
        );
      }

      const renderedText = role === 'assistant' ? stripCodexMemoryCitation(block.text) : block.text;
      const text = stripImageMarkers(renderedText);
      return text ? (
        <Markdown
          source={block.text}
          toggleable
          forceExpand={forceOpen}
          forceSource={forceOpen}
        >
          {text}
        </Markdown>
      ) : null;
    }
    case 'thinking':
      return <ThinkingBlock thinking={block.thinking} forceOpen={forceOpen} />;
    case 'tool':
      return <ToolBlock tool={block} forceOpen={forceOpen} />;
    case 'attachment':
      return <AttachmentView attachment={block.attachment} />;
  }
});

function CodexContextBlock({
  value,
  forceOpen,
}: {
  value: CodexSessionContext;
  forceOpen: boolean;
}) {
  const subtitle =
    value.kind === 'environment'
      ? 'runtime environment'
      : value.includesEnvironment
        ? 'AGENTS.md and runtime environment'
        : 'AGENTS.md instructions';
  return (
    <Collapsible
      className="tv-collapsible--system"
      icon="⚙︎"
      title="Codex session context"
      subtitle={subtitle}
      open={forceOpen || undefined}
    >
      <ClampedText className="tv-system-turn__pre" text={value.context} forceExpand={forceOpen} />
    </Collapsible>
  );
}

function AttachmentView({ attachment }: { attachment: unknown }) {
  const img = extractImage(attachment);
  if (img) {
    return (
      <figure className="tv-attachment">
        <img src={img} alt="attachment" loading="lazy" />
        <figcaption className="tv-muted">image attachment</figcaption>
      </figure>
    );
  }
  let text: string;
  try {
    text = JSON.stringify(attachment, null, 2);
  } catch {
    text = String(attachment);
  }
  return (
    <div className="tv-attachment">
      <div className="tv-tool__section-label">Attachment</div>
      <Markdown markdown={false}>{text}</Markdown>
    </div>
  );
}

export function hasRenderableContent(blocks: ThreadBlock[]): boolean {
  return blocks.some((b) => {
    if (b.kind === 'text') return stripImageMarkers(b.text).length > 0;
    return true;
  });
}
