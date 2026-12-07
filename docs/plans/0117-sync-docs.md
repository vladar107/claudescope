# 0117 — Sync docs for the 0.30.0 release

- **Status:** done
- **Date:** 2026-12-07
- **PR:** https://github.com/vladar107/claudescope/pull/170

## Context

Cross-machine sync ([0102](./0102-cross-machine-sync.md)) is on `main`, but its
docs only list the env vars and the local sync files. `README.md` and
`SECURITY.md` still say transcripts never leave the machine and that the app
makes two kinds of outbound request.

## Goal

A user can set sync up from the docs, and the privacy statements are true
again. The product site gets a screenshot of a project with several machines.

## Decisions

- **One guide page, `docs/sync.md`**, linked from both doc indexes; the
  README, `SECURITY.md`, and `agent-access.md` get a line each, not a copy.
- **Purge is left out of the guide.** `purgeUploads` has no route or button
  yet, and deleting the bucket prefix by hand breaks later pushes (a 404 on
  a recorded manifest aborts them), so no manual workaround is documented.
  The button is a backlog card.
- **The machines screenshot is shot last.** Seeding the mirror makes machine
  badges appear on every list, so `scripts/screenshots.mjs` shoots the
  existing views first, then seeds two synced machines and shoots
  `machines-{light,dark}.png`. The local machine name is pinned so the real
  hostname never reaches a shot.

## Files affected

- `docs/sync.md` — new guide.
- `README.md`, `docs/README.md`, `docs/agent-access.md`, `SECURITY.md` — links
  and corrected privacy statements.
- `scripts/screenshots.mjs`, `docs/screenshots/machines-*.png` — the new shot.
- `docs/plans/0102-cross-machine-sync.md` — status done.

## Testing

`npm run screenshots` produces both machine shots; the other screenshots are
not committed. markdownlint on the changed Markdown.
