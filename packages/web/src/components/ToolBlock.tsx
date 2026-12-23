import { useState } from 'react';
import { FilePen, FilePlus, FileText, SquareTerminal, Wrench, type LucideIcon } from 'lucide-react';
import type { ContentBlock, ToolInteraction } from '@claudescope/shared';
import { Collapsible } from './Collapsible.js';
import { CodeBlock } from './CodeBlock.js';
import { ClampedText } from './ClampedText.js';
import { Markdown } from './Markdown.js';
import { LineDiff } from './LineDiff.js';
import { extOf, MAX_HIGHLIGHT } from './diff.js';
import { extractImage } from './image.js';

export interface ToolBlockProps {
  tool: ToolInteraction;
  defaultOpen?: boolean;
  forceOpen?: boolean;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
function resultText(result: ToolInteraction['result']): string {
  if (!result) return '';
  return result.content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
    .join('\n')
    .trim();
}
function stringifyInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function Code({ code, lang, forceExpand = false }: { code: string; lang?: string; forceExpand?: boolean }) {
  if (code.length > MAX_HIGHLIGHT) {
    return <ClampedText className="tv-code-plain" text={code} code forceExpand={forceExpand} />;
  }
  return <CodeBlock code={code} lang={lang} />;
}

const READ_COMMANDS = new Set(['cat', 'bat', 'nl', 'head', 'tail', 'sed', 'less', 'more']);

function readOutputLang(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const c = command.trim();
  if (/[|&;<>`$()]/.test(c)) return undefined;
  const tokens = c.split(/\s+/);
  const cmd = (tokens[0] ?? '').split('/').pop() ?? '';
  if (!READ_COMMANDS.has(cmd)) return undefined;
  return extOf(tokens[tokens.length - 1]);
}

function FileHeader({ path, note }: { path: string; note?: string }) {
  return (
    <p className="tv-tool__file tv-mono">
      {path}
      {note ? <span className="tv-muted"> · {note}</span> : null}
    </p>
  );
}

function renderResultBlocks(blocks: ContentBlock[], forceExpand: boolean) {
  return blocks.map((block, i) => {
    if (block.type === 'text')
      return <Markdown key={i} markdown={false} forceExpand={forceExpand}>{block.text}</Markdown>;
    if (block.type === 'thinking')
      return <Markdown key={i} markdown={false} forceExpand={forceExpand}>{block.thinking}</Markdown>;
    if (block.type === 'image') {
      const src = extractImage(block);
      if (src) {
        return (
          <figure key={i} className="tv-attachment">
            <img src={src} alt="tool result image" loading="lazy" />
            <figcaption className="tv-muted">image</figcaption>
          </figure>
        );
      }
    }
    return <Markdown key={i} markdown={false} forceExpand={forceExpand}>{stringifyInput(block)}</Markdown>;
  });
}

function ResultSection({
  tool,
  isError,
  forceExpand,
}: {
  tool: ToolInteraction;
  isError: boolean;
  forceExpand: boolean;
}) {
  if (!tool.result) {
    return (
      <div className="tv-tool__section">
        <p className="tv-tool__section-label tv-muted">No result (pending or session ended)</p>
      </div>
    );
  }
  return (
    <div className="tv-tool__section">
      <p className="tv-tool__section-label">{isError ? 'Result (error)' : 'Result'}</p>
      {renderResultBlocks(tool.result.content, forceExpand)}
    </div>
  );
}

function ToolBody({
  tool,
  isError,
  forceOpen,
}: {
  tool: ToolInteraction;
  isError: boolean;
  forceOpen: boolean;
}) {
  const input = asRecord(tool.input);

  switch (tool.name) {
    case 'Edit': {
      const fp = str(input.file_path);
      return (
        <>
          {fp ? <FileHeader path={fp} note={input.replace_all ? 'replace all' : undefined} /> : null}
          <LineDiff
            oldText={str(input.old_string) ?? ''}
            newText={str(input.new_string) ?? ''}
            lang={extOf(fp)}
          />
          <ResultSection tool={tool} isError={isError} forceExpand={forceOpen} />
        </>
      );
    }
    case 'MultiEdit': {
      const fp = str(input.file_path);
      const edits = Array.isArray(input.edits) ? input.edits : [];
      return (
        <>
          {fp ? <FileHeader path={fp} /> : null}
          {edits.map((e, i) => {
            const er = asRecord(e);
            return (
              <div className="tv-tool__section" key={i}>
                <p className="tv-tool__section-label tv-muted">Edit {i + 1}</p>
                <LineDiff
                  oldText={str(er.old_string) ?? ''}
                  newText={str(er.new_string) ?? ''}
                  lang={extOf(fp)}
                />
              </div>
            );
          })}
          <ResultSection tool={tool} isError={isError} forceExpand={forceOpen} />
        </>
      );
    }
    case 'Write': {
      const fp = str(input.file_path);
      return (
        <>
          {fp ? <FileHeader path={fp} /> : null}
          <Code code={str(input.content) ?? ''} lang={extOf(fp)} forceExpand={forceOpen} />
          <ResultSection tool={tool} isError={isError} forceExpand={forceOpen} />
        </>
      );
    }
    case 'Read': {
      const fp = str(input.file_path);
      const text = resultText(tool.result);
      const hasNonTextBlocks = tool.result
        ? tool.result.content.some((b) => b.type !== 'text' && b.type !== 'thinking')
        : false;
      return (
        <>
          {fp ? <FileHeader path={fp} /> : null}
          {tool.result && !hasNonTextBlocks ? (
            <Code code={text} lang={extOf(fp)} forceExpand={forceOpen} />
          ) : (
            <ResultSection tool={tool} isError={isError} forceExpand={forceOpen} />
          )}
        </>
      );
    }
    case 'Bash': {
      const out = resultText(tool.result);
      const outLang = isError ? undefined : readOutputLang(str(input.command));
      return (
        <>
          {str(input.description) ? (
            <p className="tv-tool__section-label tv-muted">{str(input.description)}</p>
          ) : null}
          <Code code={str(input.command) ?? ''} lang="bash" forceExpand={forceOpen} />
          {out ? (
            <div className="tv-tool__section">
              <p className="tv-tool__section-label">{isError ? 'Output (error)' : 'Output'}</p>
              {outLang ? (
                <Code code={out} lang={outLang} forceExpand={forceOpen} />
              ) : (
                <ClampedText className="tv-code-plain" text={out} code forceExpand={forceOpen} />
              )}
            </div>
          ) : null}
        </>
      );
    }
    default:
      return (
        <>
          <div className="tv-tool__section">
            <p className="tv-tool__section-label">Input</p>
            <Code code={stringifyInput(tool.input)} lang="json" forceExpand={forceOpen} />
          </div>
          <ResultSection tool={tool} isError={isError} forceExpand={forceOpen} />
        </>
      );
  }
}

const TOOL_ICONS: Record<string, LucideIcon> = {
  Read: FileText,
  Edit: FilePen,
  MultiEdit: FilePen,
  Write: FilePlus,
  Bash: SquareTerminal,
};

function shortToolId(id: string): string {
  const stripped = id.replace(/^(call_|toolu_|tool_)/i, '');
  return stripped.length > 10 ? stripped.slice(0, 8) : stripped;
}

export function toolInputFileName(input: unknown): string {
  const fp = str(asRecord(input).file_path);
  if (!fp) return '';
  return fp.split(/[/\\]/).filter(Boolean).pop() ?? fp;
}

function toolDescriptor(tool: ToolInteraction): string {
  const file = toolInputFileName(tool.input);
  if (file) return file;
  return tool.id ? `call · ${shortToolId(tool.id)}` : '';
}

export function ToolBlock({ tool, defaultOpen = false, forceOpen = false }: ToolBlockProps) {
  const isError = tool.result?.isError === true;
  const [userOpen, setUserOpen] = useState(defaultOpen);
  const open = userOpen || forceOpen;
  const Icon = TOOL_ICONS[tool.name] ?? Wrench;
  const className = [
    'tv-collapsible--tool',
    'tv-collapsible--quiet',
    isError ? 'tv-collapsible--error' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Collapsible
      className={className}
      open={open}
      onToggle={setUserOpen}
      icon={<Icon size={14} aria-hidden="true" />}
      title={tool.name}
      subtitle={toolDescriptor(tool)}
      headerExtra={
        <>
          {isError ? (
            <span className="tv-chip" style={{ color: 'var(--tv-danger)' }}>
              error
            </span>
          ) : null}
          {!open ? (
            <span className="tv-collapsible__details" aria-hidden="true">
              details
            </span>
          ) : null}
        </>
      }
    >
      <ToolBody tool={tool} isError={isError} forceOpen={forceOpen} />
    </Collapsible>
  );
}
