import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export interface SearchCall {
  id: string;
  ts: string;
  query: string;
  literal: boolean;
  role?: string;
  project?: string;
  limit: number;
  /** Calls of one message were sent before the agent saw any of their answers. */
  messageId?: string;
  /** The call got no answer: it was refused, or the index was still building. */
  failed?: boolean;
  answered?: boolean;
}

export interface Episode {
  id: string;
  sessionId: string;
  /** What the user, and then the agent, last wrote before the first search. */
  purpose: string;
  calls: SearchCall[];
  /** Sessions read after a search of the episode. */
  opened: { sessionId: string; ts: string }[];
}

type Event = { kind: 'search'; call: SearchCall } | { kind: 'open'; id: string; ts: string; sessionId: string };

const EPISODE_GAP_MS = 15 * 60_000;
const DEFAULT_LIMIT = 20;

interface ShellCommand {
  start: number;
  /** Null when the shell would have to expand something. */
  words: string[] | null;
}

/** The simple commands of a script. Quoted text and heredoc bodies only look like commands, so they give none. */
function shellCommands(script: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  const heredocs: string[] = [];
  let words: string[] = [];
  let word: string | null = null;
  let expands = false;
  let redirect: string | null = null;
  let start = -1;
  const endWord = (): void => {
    if (word !== null && redirect !== null) {
      if (redirect === '<<') heredocs.push(word);
      redirect = null;
    } else if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    redirect = null;
    if (words.length > 0 || expands) commands.push({ start, words: expands ? null : words });
    [words, expands, start] = [[], false, -1];
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (start < 0 && !/[\s;&|()]/.test(c)) start = i;
    if (c === '\\') {
      if (script[++i] !== '\n') word = (word ?? '') + (script[i] ?? '');
    } else if (c === "'") {
      const end = script.indexOf("'", i + 1);
      word = (word ?? '') + script.slice(i + 1, end < 0 ? undefined : end);
      if (end < 0) expands = true;
      i = end < 0 ? script.length : end;
    } else if (c === '"') {
      word ??= '';
      for (i++; i < script.length && script[i] !== '"'; i++) {
        if (script[i] === '$' || script[i] === '`') expands ||= redirect === null;
        if (script[i] === '\\' && '"\\$`\n'.includes(script[i + 1] ?? ' ')) {
          if (script[++i] === '\n') continue;
        }
        word += script[i];
      }
      if (i >= script.length) expands = true;
    } else if (c === '$' || c === '`') {
      // Where the output goes does not change the search.
      expands ||= redirect === null;
      word ??= '';
    } else if (c === '#' && word === null) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (c === '<' || c === '>') {
      // `2>&1`: the digit belongs to the redirection.
      if (word !== null && /^\d$/.test(word)) word = null;
      endWord();
      redirect = /^<<-?(?!<)/.exec(script.slice(i, i + 4)) ? '<<' : c;
      i += /^(<<<|<<-|<<|>>|[<>]&|>\||[<>])/.exec(script.slice(i, i + 3))![0].length - 1;
    } else if (/[\n;|&()]/.test(c)) {
      endCommand();
      if (c !== '\n') continue;
      for (let end = heredocs.shift(); end !== undefined; end = heredocs.shift()) {
        let line: string;
        do {
          const next = script.indexOf('\n', i + 1);
          line = script.slice(i + 1, next < 0 ? undefined : next);
          i = next < 0 ? script.length : next;
        } while (line.replace(/^\t+/, '') !== end && i < script.length);
      }
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endCommand();
  return commands;
}

/** The words of the first simple command, or null when the shell would have to expand something. */
export function shellWords(command: string): string[] | null {
  const [first] = shellCommands(command);
  return first ? first.words : [];
}

const VALUE_FLAGS = new Set(['--project', '--role', '--scope', '--limit', '--around', '--radius', '--offset', '--tail', '--max-tool-chars']);

function parseCli(id: string, ts: string, command: string): Event[] {
  const events: Event[] = [];
  for (const { start, words } of shellCommands(command)) {
    if (words?.[0] !== 'claudescope' || (words[1] !== 'search' && words[1] !== 'session')) continue;
    const flags = new Map<string, string>();
    const rest: string[] = [];
    for (let i = 2; i < words.length; i++) {
      const [flag = '', value] = words[i]!.split(/=(.*)/s);
      if (VALUE_FLAGS.has(flag)) flags.set(flag, value ?? words[++i] ?? '');
      else if (flag.startsWith('--')) flags.set(flag, '');
      else rest.push(words[i]!);
    }
    const text = rest[0]?.trim();
    // A placeholder: the command stands in a loop, in prose or in a usage text.
    if (!text || /^[<{].*[>}]$/.test(text) || flags.has('--help')) continue;
    const eventId = `${id}:${start}`;
    if (words[1] === 'session') events.push({ kind: 'open', id: eventId, ts, sessionId: text });
    else if (flags.get('--scope') !== 'memory') {
      events.push({
        kind: 'search',
        call: {
          id: eventId,
          ts,
          query: text,
          literal: flags.has('--literal'),
          role: flags.get('--role'),
          project: flags.get('--project'),
          limit: Number(flags.get('--limit')) || DEFAULT_LIMIT,
        },
      });
    }
  }
  return events;
}

function toolEvents(block: { id?: string; name?: string; input?: Record<string, unknown> | null }, ts: string): Event[] {
  const { id = '', name = '' } = block;
  const input = block.input ?? {};
  const str = (key: string): string | undefined => (typeof input[key] === 'string' ? (input[key] as string) : undefined);
  if (name.endsWith('__search_transcripts')) {
    const query = str('query')?.trim();
    if (!query || str('scope') === 'memory') return [];
    const limit = Number(input.limit) || DEFAULT_LIMIT;
    return [{ kind: 'search', call: { id, ts, query, literal: input.literal === true, role: str('role'), project: str('project'), limit } }];
  }
  if (name.endsWith('__get_session')) {
    const sessionId = str('sessionId');
    return sessionId ? [{ kind: 'open', id, ts, sessionId }] : [];
  }
  return name === 'Bash' ? parseCli(id, ts, str('command') ?? '') : [];
}

const PURPOSE_CHARS = 700;

function writtenText(content: unknown): string {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  if (blocks.some((b) => b?.type === 'tool_result')) return '';
  return blocks.flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n').trim();
}

const SEARCH_MARKS = ['__search_transcripts', 'claudescope search'];

/** A quick look at the bytes, as few transcripts hold a search and parsing them all is slow. */
export async function mayHoldSearch(file: string): Promise<boolean> {
  let tail = '';
  for await (const chunk of createReadStream(file, { encoding: 'latin1', highWaterMark: 4 << 20 })) {
    const text = tail + chunk;
    if (SEARCH_MARKS.some((mark) => text.includes(mark))) return true;
    tail = text.slice(-SEARCH_MARKS[0]!.length);
  }
  return false;
}

/** True when the agent sent a new query after it saw an answer. */
export function isReformulated({ calls }: Episode): boolean {
  const answered = calls.filter((c) => c.answered);
  return answered.some((c, i) => {
    const earlier = answered.slice(0, i).filter((d) => d.messageId !== c.messageId);
    return earlier.length > 0 && earlier.every((d) => d.query !== c.query);
  });
}

function resultText(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => b?.text ?? '').join('\n') : '';
}

/** The search episodes of one Claude Code transcript. `seen` drops the calls that a fork or mirror copied. */
export async function readEpisodes(file: string, seen: Set<string>): Promise<Episode[]> {
  const episodes: Episode[] = [];
  let current: Episode | undefined;
  const pending = new Map<string, SearchCall[]>();
  let last = 0;
  let asked = '';
  let said = '';
  for await (const line of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
    const uses = line.includes('"tool_use"') && /__search_transcripts|__get_session|claudescope se/.test(line);
    if (!uses && !/"type":\s*"(user|text)"/.test(line)) continue;
    let row: { type?: string; sessionId?: string; timestamp?: string; message?: { id?: string; content?: unknown } };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of row.type === 'user' && Array.isArray(row.message?.content) ? row.message.content : []) {
      const calls = block?.type === 'tool_result' ? pending.get(block.tool_use_id) : undefined;
      // Only at the start: a good answer can quote the sentence.
      const failed = block.is_error === true || /^\W*(The claudescope )?index is still building/i.test(resultText(block.content));
      for (const call of calls ?? []) {
        if (failed) call.failed = true;
        else call.answered = true;
      }
    }
    const text = writtenText(row.message?.content).slice(0, PURPOSE_CHARS);
    if (row.type === 'user' && text) [asked, said] = [text, ''];
    if (row.type === 'assistant' && text) said = text;
    if (row.type !== 'assistant' || !row.sessionId || !row.timestamp || !Array.isArray(row.message?.content)) continue;
    for (const block of row.message.content) {
      if (block?.type !== 'tool_use') continue;
      for (const event of toolEvents(block, row.timestamp)) {
        const id = event.kind === 'search' ? event.call.id : event.id;
        if (seen.has(id)) continue;
        seen.add(id);
        const at = Date.parse(row.timestamp);
        if (event.kind === 'search') {
          // A read ends the hunt: the next search looks for something else, or for more of it.
          if (!current || current.opened.length > 0 || at - last > EPISODE_GAP_MS) {
            current = { id: event.call.id, sessionId: row.sessionId, purpose: `${asked}\n---\n${said}`, calls: [], opened: [] };
            episodes.push(current);
          }
          event.call.messageId = row.message.id;
          current.calls.push(event.call);
          pending.set(block.id, [...(pending.get(block.id) ?? []), event.call]);
        } else if (current && at - last <= EPISODE_GAP_MS && event.sessionId !== row.sessionId) {
          if (!current.opened.some((o) => o.sessionId === event.sessionId)) {
            current.opened.push({ sessionId: event.sessionId, ts: event.ts });
          }
        }
        last = at;
      }
    }
  }
  return episodes;
}
