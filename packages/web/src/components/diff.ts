/**
 * Line-diff primitives re-exported from the shared package (they moved there so
 * the server can diff edits for Markdown output too). Web-only rendering
 * constants stay here.
 */

export { extOf, lineDiff } from '@claudescope/shared';

/** Skip syntax highlighting for payloads larger than this (Shiki gets slow). */
export const MAX_HIGHLIGHT = 60_000;
