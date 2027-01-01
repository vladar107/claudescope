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
