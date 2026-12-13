const IMAGE_MARKER_RE = /\[Image(?:\s+#\d+|:[^\]]*)\]/g;

export function stripImageMarkers(text: string): string {
  return text.replace(IMAGE_MARKER_RE, '').trim();
}

const CODEX_MEMORY_CITATION_RE =
  /\s*<oai-mem-citation>\s*<citation_entries>[\s\S]*?<\/citation_entries>\s*<rollout_ids>[\s\S]*?<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/i;

export function stripCodexMemoryCitation(text: string): string {
  const match = CODEX_MEMORY_CITATION_RE.exec(text);
  return match ? text.slice(0, match.index).trimEnd() : text;
}

export interface CodexSessionContext {
  context: string;
  remainder: string;
  kind: 'instructions' | 'environment';
  includesEnvironment: boolean;
}

export function splitCodexSessionContext(text: string): CodexSessionContext | null {
  const leadingWhitespace = text.search(/\S|$/);
  const source = text.slice(leadingWhitespace);
  const instructionsOpen = '<INSTRUCTIONS>';
  const instructionsClose = '</INSTRUCTIONS>';
  const environmentOpen = '<environment_context>';
  const environmentClose = '</environment_context>';

  let end = 0;
  let kind: CodexSessionContext['kind'];
  let includesEnvironment = false;

  if (source.startsWith('# AGENTS.md instructions for ')) {
    const open = source.indexOf(instructionsOpen);
    const close = source.indexOf(instructionsClose, open + instructionsOpen.length);
    if (open < 0 || close < 0) return null;
    end = close + instructionsClose.length;
    kind = 'instructions';

    const gap = source.slice(end).match(/^\s*/)?.[0].length ?? 0;
    const environmentStart = end + gap;
    if (source.startsWith(environmentOpen, environmentStart)) {
      const environmentEnd = source.indexOf(
        environmentClose,
        environmentStart + environmentOpen.length,
      );
      if (environmentEnd < 0) return null;
      end = environmentEnd + environmentClose.length;
      includesEnvironment = true;
    }
  } else if (source.startsWith(environmentOpen)) {
    const close = source.indexOf(environmentClose, environmentOpen.length);
    if (close < 0) return null;
    end = close + environmentClose.length;
    kind = 'environment';
    includesEnvironment = true;
  } else {
    return null;
  }

  const absoluteEnd = leadingWhitespace + end;
  return {
    context: text.slice(0, absoluteEnd).trimEnd(),
    remainder: text.slice(absoluteEnd).trimStart(),
    kind,
    includesEnvironment,
  };
}

export function isInheritedCodexContext(text: string, isSidechain: boolean): boolean {
  return isSidechain && splitCodexSessionContext(text) !== null;
}

const SYSTEM_TURN_TAGS: { tag: string; label: string }[] = [
  { tag: '<task-notification>', label: 'Task notification' },
  { tag: '<system-reminder>', label: 'System reminder' },
  { tag: '<local-command-stdout>', label: 'Command output' },
  { tag: '<local-command-stderr>', label: 'Command output' },
  { tag: '<local-command-caveat>', label: 'Command note' },
  { tag: '<command-name>', label: 'Slash command' },
  { tag: '<command-message>', label: 'Slash command' },
  { tag: '<bash-input>', label: 'Bash input' },
  { tag: '<bash-stdout>', label: 'Bash output' },
  { tag: '<bash-stderr>', label: 'Bash output' },
];

export function classifySystemText(text: string): string | null {
  const trimmed = text.trimStart();
  const hit = SYSTEM_TURN_TAGS.find((t) => trimmed.startsWith(t.tag));
  return hit ? hit.label : null;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function tagContent(text: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m?.[1] ?? null;
}

export type CommandTurn =
  | { kind: 'slash'; name: string; args: string }
  | { kind: 'bash-input'; command: string }
  | { kind: 'bash-output'; stdout: string; stderr: string }
  | { kind: 'local-output'; text: string };

export function parseCommandTurn(text: string): CommandTurn | null {
  const trimmed = text.trimStart();

  if (trimmed.startsWith('<command-name>')) {
    const name = tagContent(trimmed, 'command-name');
    if (name === null) return null;
    return { kind: 'slash', name: name.trim(), args: (tagContent(trimmed, 'command-args') ?? '').trim() };
  }

  if (trimmed.startsWith('<bash-input>')) {
    const command = tagContent(trimmed, 'bash-input');
    if (command === null) return null;
    return { kind: 'bash-input', command: command.trim() };
  }

  if (trimmed.startsWith('<bash-stdout>') || trimmed.startsWith('<bash-stderr>')) {
    return {
      kind: 'bash-output',
      stdout: stripAnsi(tagContent(trimmed, 'bash-stdout') ?? ''),
      stderr: stripAnsi(tagContent(trimmed, 'bash-stderr') ?? ''),
    };
  }

  if (
    trimmed.startsWith('<local-command-stdout>') ||
    trimmed.startsWith('<local-command-stderr>') ||
    trimmed.startsWith('<local-command-caveat>')
  ) {
    const inner =
      tagContent(trimmed, 'local-command-stdout') ??
      tagContent(trimmed, 'local-command-stderr') ??
      tagContent(trimmed, 'local-command-caveat');
    if (inner === null) return null;
    return { kind: 'local-output', text: stripAnsi(inner).trim() };
  }

  return null;
}
