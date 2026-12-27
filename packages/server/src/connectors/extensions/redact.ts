export const REDACTED = '•••';

const SECRET_NAME =
  /token|secret|passw|passphrase|pwd|api[-_]?key|apikey|auth|bearer|credential|private[-_]?key|access[-_]?key|license[-_]?key|client[-_]?id|session|cookie|signature|^(?:key|pass|pw|pat|u|p|user|username)$/i;

const KNOWN_PREFIX =
  /^(?:sk-|sk_|rk_|pk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|glpat-|AKIA|ASIA|AIza|npm_|eyJ)/;

function looksLikeCredential(v: string): boolean {
  if (KNOWN_PREFIX.test(v) && v.length >= 12) return true;
  return v.length >= 24 && /^[A-Za-z0-9_\-+=]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
}

function looksLikeTokenSegment(seg: string): boolean {
  return looksLikeCredential(seg) || (seg.length >= 16 && /[0-9]/.test(seg) && /[A-Za-z]/.test(seg));
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function sanitizeUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const path = u.pathname
    .split('/')
    .map((seg) => (looksLikeTokenSegment(decodeSegment(seg)) ? REDACTED : seg))
    .join('/');
  return `${u.protocol}//${u.host}${path === '/' ? '' : path}`;
}

// The bounded repeat keeps redaction linear: a repository can commit a megabyte-long word.
const URL_RUN = /[A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/[^\s"'<>`]+/g;

function isSecretFlag(arg: string): boolean {
  const m = /^-{1,2}([A-Za-z0-9][\w-]*)$/.exec(arg.replace(/^(["'])(.*)\1$/, '$2'));
  return !!m && SECRET_NAME.test(m[1]!);
}

const MAX_NESTING = 8;

function redactToken(tok: string, depth = 0): string {
  // A word of thousands of nested quotes would overflow the stack.
  if (depth > MAX_NESTING) return REDACTED;
  const q = /^(["'])(.*)\1$/s.exec(tok);
  if (q) return `${q[1]}${redactToken(q[2]!, depth + 1)}${q[1]}`;

  const flag = /^(-{1,2}[A-Za-z0-9][\w-]*)=(.*)$/s.exec(tok);
  if (flag) {
    const name = flag[1]!.replace(/^-+/, '');
    return SECRET_NAME.test(name) ? `${flag[1]}=${REDACTED}` : `${flag[1]}=${redactToken(flag[2]!, depth + 1)}`;
  }

  // A Python requirement pin (`pkg==1.2.3`) is a package version, not an assignment.
  const pin = /^([A-Za-z0-9][\w.-]*)(\[[\w,.-]*\])?==\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?$/.exec(tok);
  if (pin && !SECRET_NAME.test(pin[1]!) && !looksLikeCredential(pin[1]!) && !(pin[2] ?? '').slice(1, -1).split(',').some(looksLikeCredential)) {
    return tok;
  }

  const assign = /^([A-Za-z_][\w-]*)=(.*)$/s.exec(tok);
  if (assign) return `${assign[1]}=${REDACTED}`;

  if (/^-p[^-\s]/.test(tok)) return `-p${REDACTED}`;

  return tok
    .replace(URL_RUN, (url) => sanitizeUrl(url) ?? REDACTED)
    .replace(/[A-Za-z0-9_\-+=]+/g, (run) => (looksLikeCredential(run) ? REDACTED : run));
}

// One argument is one value: a secret may hold spaces, so nothing after the name may stay.
// Only a flag is stepped through (`--env=API_KEY=two words`): what follows any other name is a
// value, and one ending in `=` (base64) would pass for a name and be shown.
function redactNamedValue(arg: string): string | undefined {
  if (!/\s/.test(arg)) return undefined;
  const names = /\s*(-{0,2})([A-Za-z_][\w-]*)(=|\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?/iy;
  for (let m = names.exec(arg); m; m = names.exec(arg)) {
    if (SECRET_NAME.test(m[2]!)) return `${arg.slice(0, names.lastIndex)}${REDACTED}`;
    if (!m[1] || m[3] !== '=') return undefined;
  }
  return undefined;
}

export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    out.push(i > 0 && isSecretFlag(args[i - 1]!) ? REDACTED : (redactNamedValue(arg) ?? redactCommandLine(arg)));
  }
  return out;
}

// `name: value`, up to the closing quote or the end of the line. The lookbehind keeps it linear:
// a long word is tried once, not once per character.
function redactNamedValues(text: string): string {
  const names = /(?<![\w-])([\w-]+)\s*:\s*(?!\s|Bearer\b|Basic\b|Token\b)(?=[^"'\n])/g;
  let out = '';
  let end = 0;
  for (const m of text.matchAll(names)) {
    const letter = m[1]!.search(/\b[A-Za-z]/);
    if (m.index < end || letter < 0) continue;
    const start = m.index + m[0].length;
    const stop = start + text.slice(start).search(/["'\n]|$/);
    out += text.slice(end, start) + (SECRET_NAME.test(m[1]!.slice(letter)) ? REDACTED : text.slice(start, stop));
    end = stop;
  }
  return out + text.slice(end);
}

const MAX_COMMAND_CHARS = 16 * 1024;

export function redactCommandLine(cmd: string): string {
  // Replaced whole: cutting it could split a credential into a part no pattern recognises.
  if (cmd.length > MAX_COMMAND_CHARS) return REDACTED;
  const headerSafe = cmd
    .replace(/("([\w-]+)"\s*:\s*")([^"]*)(")/g, (m, open: string, name: string, _v: string, close: string) =>
      SECRET_NAME.test(name) ? `${open}${REDACTED}${close}` : m,
    )
    .replace(/\b(Bearer|Basic|Token)\s+[^\s"']+/gi, `$1 ${REDACTED}`);
  const parts = redactNamedValues(headerSafe).match(/(?:[^\s"']+|"[^"]*"|'[^']*'|["'])+|\s+/g) ?? [];
  let prevWord = '';
  return parts
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      const out = prevWord && isSecretFlag(prevWord) ? REDACTED : redactToken(part);
      prevWord = part;
      return out;
    })
    .join('');
}

export function sanitizeSource(spec: string): string {
  return redactCommandLine(spec);
}
