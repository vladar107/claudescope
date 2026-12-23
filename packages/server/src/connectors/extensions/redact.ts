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

const URL_RUN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>`]+/g;

function isSecretFlag(arg: string): boolean {
  const m = /^-{1,2}([A-Za-z0-9][\w-]*)$/.exec(arg.replace(/^(["'])(.*)\1$/, '$2'));
  return !!m && SECRET_NAME.test(m[1]!);
}

function redactToken(tok: string): string {
  const q = /^(["'])(.*)\1$/s.exec(tok);
  if (q) return `${q[1]}${redactToken(q[2]!)}${q[1]}`;

  const flag = /^(-{1,2}[A-Za-z0-9][\w-]*)=(.*)$/s.exec(tok);
  if (flag) {
    const name = flag[1]!.replace(/^-+/, '');
    return SECRET_NAME.test(name) ? `${flag[1]}=${REDACTED}` : `${flag[1]}=${redactToken(flag[2]!)}`;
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
function redactNamedValue(arg: string): string | undefined {
  if (!/\s/.test(arg)) return undefined;
  const m = /^(-{0,2}([A-Za-z_][\w-]*)(?:=|\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?)/i.exec(arg);
  return m && SECRET_NAME.test(m[2]!) ? `${m[1]}${REDACTED}` : undefined;
}

export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    out.push(i > 0 && isSecretFlag(args[i - 1]!) ? REDACTED : (redactNamedValue(arg) ?? redactCommandLine(arg)));
  }
  return out;
}

export function redactCommandLine(cmd: string): string {
  const headerSafe = cmd
    .replace(/("([\w-]+)"\s*:\s*")([^"]*)(")/g, (m, open: string, name: string, _v: string, close: string) =>
      SECRET_NAME.test(name) ? `${open}${REDACTED}${close}` : m,
    )
    .replace(/\b(Bearer|Basic|Token)\s+[^\s"']+/gi, `$1 ${REDACTED}`)
    .replace(/\b([A-Za-z][\w-]*)(\s*:\s*)(?!\s|Bearer\b|Basic\b|Token\b)([^"'\n]+)/g, (m, name: string, sep: string) =>
      SECRET_NAME.test(name) ? `${name}${sep}${REDACTED}` : m,
    );
  const parts = headerSafe.match(/(?:[^\s"']+|"[^"]*"|'[^']*'|["'])+|\s+/g) ?? [];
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
