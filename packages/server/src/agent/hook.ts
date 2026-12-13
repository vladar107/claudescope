const MAX_STDIN_BYTES = 1024 * 1024;
// The hook embeds this id in a shell command.
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

function compactedSessionId(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { session_id: sessionId, source } = parsed as Record<string, unknown>;
  if (source !== 'compact') return null;
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId) ? sessionId : null;
}

function hookLine(additionalContext: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
  });
}

function compactContext(sessionId: string): string {
  return (
    "ClaudeScope: this session's context was compacted; the full pre-compaction " +
    `transcript stays indexed locally. Read its end with: claudescope session ${sessionId} --tail 20 --redact`
  );
}

function disabled(env: NodeJS.ProcessEnv): boolean {
  const v = env.CLAUDESCOPE_HOOKS?.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off';
}

export function runSessionStartHook(
  rawStdin: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (disabled(env)) return null;
  const sessionId = compactedSessionId(rawStdin);
  return sessionId === null ? null : hookLine(compactContext(sessionId));
}

async function readStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = chunk as Buffer;
    chunks.push(buf);
    total += buf.length;
    if (total >= maxBytes) break;
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

export async function sessionStartHookMain(): Promise<void> {
  try {
    if (process.stdin.isTTY) return;
    const line = runSessionStartHook(await readStdin(MAX_STDIN_BYTES));
    if (line) process.stdout.write(`${line}\n`);
  } catch (err) {
    if (process.env.CLAUDESCOPE_HOOK_DEBUG) {
      process.stderr.write(`claudescope hook: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}
