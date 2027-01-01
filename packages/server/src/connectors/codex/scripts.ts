interface JsToken {
  kind: 'identifier' | 'string' | 'punctuation';
  value: string;
}

const JS_IDENTIFIER_START = /[A-Za-z_$]/;
const JS_IDENTIFIER_PART = /[A-Za-z0-9_$]/;
const HEX = /^[0-9a-f]+$/i;

function readJsString(
  source: string,
  start: number,
): { value: string; end: number } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;

  let value = '';
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === quote) return { value, end: i + 1 };
    if (quote === '`' && ch === '$' && source[i + 1] === '{') return null;
    if (ch === '\n' || ch === '\r') {
      if (quote !== '`') return null;
      value += ch;
      i += 1;
      continue;
    }
    if (ch !== '\\') {
      value += ch;
      i += 1;
      continue;
    }

    i += 1;
    if (i >= source.length) return null;
    const escaped = source[i++]!;
    if (escaped === '\n') continue;
    if (escaped === '\r') {
      if (source[i] === '\n') i += 1;
      continue;
    }
    const simple: Record<string, string> = {
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      v: '\v',
      '\\': '\\',
      '"': '"',
      "'": "'",
      '`': '`',
    };
    if (escaped in simple) {
      value += simple[escaped]!;
      continue;
    }
    if (escaped === '0') {
      if (/[0-9]/.test(source[i] ?? '')) return null;
      value += '\0';
      continue;
    }
    if (escaped === 'x') {
      const digits = source.slice(i, i + 2);
      if (digits.length !== 2 || !HEX.test(digits)) return null;
      value += String.fromCharCode(Number.parseInt(digits, 16));
      i += 2;
      continue;
    }
    if (escaped === 'u') {
      if (source[i] === '{') {
        const end = source.indexOf('}', i + 1);
        if (end < 0) return null;
        const digits = source.slice(i + 1, end);
        const point = Number.parseInt(digits, 16);
        if (!digits || !HEX.test(digits) || point > 0x10ffff) return null;
        value += String.fromCodePoint(point);
        i = end + 1;
      } else {
        const digits = source.slice(i, i + 4);
        if (digits.length !== 4 || !HEX.test(digits)) return null;
        value += String.fromCharCode(Number.parseInt(digits, 16));
        i += 4;
      }
      continue;
    }
    value += escaped;
  }
  return null;
}

// Guessing at dynamic JavaScript could report edits that never ran.
function scanStaticJs(source: string, start: number, oneObject: boolean): { tokens: JsToken[]; end: number } | null {
  const tokens: JsToken[] = [];
  let i = start;
  let braceDepth = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    if (ch === '/') return null;
    if (ch === '"' || ch === "'" || ch === '`') {
      const parsed = readJsString(source, i);
      if (!parsed) return null;
      tokens.push({ kind: 'string', value: parsed.value });
      i = parsed.end;
      continue;
    }
    if (JS_IDENTIFIER_START.test(ch)) {
      const start = i++;
      while (i < source.length && JS_IDENTIFIER_PART.test(source[i]!)) i += 1;
      tokens.push({
        kind: 'identifier',
        value: source.slice(start, i),
      });
      continue;
    }
    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
    }
    tokens.push({ kind: 'punctuation', value: ch });
    if (ch === '{') braceDepth += 1;
    i += 1;
    if (oneObject && ch === '}' && braceDepth === 0) return { tokens, end: i };
  }
  return braceDepth === 0 && !oneObject ? { tokens, end: i } : null;
}

/** The patch of a script that does nothing but apply it. */
export function nestedApplyPatch(source: string): string | null {
  const tokens = scanStaticJs(source, 0, false)?.tokens;
  if (!tokens) return null;
  if (tokens.at(-1)?.value === ';') tokens.pop();
  const values = tokens.map((token) => token.value);

  if (
    tokens.length === 10 &&
    values.join('\0') ===
      ['text', '(', 'await', 'tools', '.', 'apply_patch', '(', tokens[7]!.value, ')', ')'].join('\0') &&
    tokens[7]!.kind === 'string'
  ) {
    return tokens[7]!.value;
  }

  if (
    tokens.length === 15 &&
    tokens[1]!.kind === 'identifier' &&
    tokens[3]!.kind === 'string' &&
    tokens[12]!.kind === 'identifier' &&
    tokens[1]!.value === tokens[12]!.value &&
    values.join('\0') ===
      [
        'const', tokens[1]!.value, '=', tokens[3]!.value, ';',
        'text', '(', 'await', 'tools', '.', 'apply_patch', '(', tokens[12]!.value, ')', ')',
      ].join('\0')
  ) {
    return tokens[3]!.value;
  }
  return null;
}

export interface ScriptCommand {
  command: string;
  /** Whether the script prints the whole result of the tool, which has the exit code. */
  printsResult: boolean;
}

const COMMAND_START_RE =
  /^(?:\s|\/\/[^\n]*(?:\n|$))*(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*|(text)\s*\(\s*(?:JSON\.stringify\s*\(\s*|\(\s*)?)?await\s+tools\s*\.\s*exec_command\s*\(\s*(?=\{)/;
const RUNS_MORE_RE = /\btools\s*[.[?]|[=(,]\s*tools\b|\b(?:eval|load|Function)\s*\(|\bglobalThis\b/;
const PRINTS_VARIABLE_RE =
  /^\s*\)\s*(?:;\s*)?text\s*\(\s*(?:JSON\.stringify\s*\(\s*([\w$]+)\s*(?:,\s*null\s*,\s*\d+\s*)?\)|([\w$]+))\s*\)[\s;]*$/;

/** The command of a script that runs one fixed command and calls no other tool. */
export function nestedCommand(source: string): ScriptCommand | null {
  const start = source.match(COMMAND_START_RE);
  if (!start) return null;
  const args = scanStaticJs(source, start[0].length, true);
  if (!args) return null;
  const { tokens, end } = args;
  const isPunctuation = (at: number, ...values: string[]): boolean =>
    tokens[at]?.kind === 'punctuation' && values.includes(tokens[at].value);
  const commands = tokens.filter(
    (token, i) =>
      token.kind === 'string' &&
      tokens[i - 2]?.value === 'cmd' &&
      isPunctuation(i - 3, '{', ',') &&
      isPunctuation(i - 1, ':') &&
      isPunctuation(i + 1, '}', ','),
  );
  const rest = source.slice(end);
  if (commands.length !== 1 || !commands[0]!.value || RUNS_MORE_RE.test(rest)) return null;
  const printed = rest.match(PRINTS_VARIABLE_RE);
  const printsResult = start[2] ? /^[\s);]*$/.test(rest) : !!start[1] && (printed?.[1] ?? printed?.[2]) === start[1];
  return { command: commands[0]!.value, printsResult };
}

/** Whether a string of the script is this command, in the usual ways to write it. */
export function namesCommand(source: string, command: string): boolean {
  const json = JSON.stringify(command);
  const single = `'${json.slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;
  const template = `\`${command.replace(/\\|`|\$\{/g, '\\$&')}\``;
  return [json, single, template].some((literal) => source.includes(literal));
}
