import { sqlString } from '../../db/duckdb.js';

const DESKTOP_APP = 'Codex Desktop';
// The terminal UI, under its name of today and that of older versions.
const TERMINAL_UI = new Set(['codex-tui', 'codex_cli_rs']);

/** The client that started a session. The terminal UI gets the value that Claude Code's has, so that one filter holds both. */
export function codexClient(originator: string): string | null {
  return TERMINAL_UI.has(originator) ? 'cli' : originator || null;
}

// The app cannot be told to use another folder.
const CHAT_FOLDER = String.raw`[/\\]Documents[/\\]Codex[/\\]\d{4}-\d{2}-\d{2}[/\\][^/\\]+$`;

/** The desktop app gives each chat without a project a folder of its own, `~/Documents/Codex/<date>/<first words>`. */
export function codexOutsideProjectSql(cwdExpr: string, surfaceExpr: string): string {
  return `(${surfaceExpr} = ${sqlString(DESKTOP_APP)} AND regexp_matches(${cwdExpr}, ${sqlString(CHAT_FOLDER)}))`;
}
