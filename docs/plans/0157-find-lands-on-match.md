# 0157. Find in session lands on the match

- **Status:** done
- **Date:** 2026-12-30
- **PR:** [#245](https://github.com/vladar107/claudescope/pull/245)

## Context

Find in session scrolled smoothly to a match. Turns outside the screen count as
280 px until the browser lays them out, so the page changed its height during the
scroll. In a synthetic session of 400 turns, every far step ended 13,000 to
57,000 px away from the match.

## Goal

Every step puts the match in the middle of the screen, and the reader can scroll
away from it.

## Decisions

- **Jump, then hold the match with `holdAnchor`.** A jump alone is wrong while a
  long session still adds turns to the page.
- **Centre the match, not the element around it.** That element can be taller than
  the screen, or wider in Bash output.
- **The reader's scrolling and steps win.** The second attempt after 200 ms no
  longer scrolls once the reader used the wheel or touch, and a step taken before
  the first match is marked is kept.
- **The tests run in Chromium.** They depend on layout, which jsdom does not have.
  They have their own command and CI job, so `npm test` needs no browser.

## Files affected

- `packages/web/src/pages/session/finderDom.ts`, `SessionPage.tsx`: the fix.
- `packages/web/test/browser/finder-scroll.browser.ts`: the tests.
- `vitest.browser.config.ts`, `package.json`, `.github/workflows/ci.yml`: the
  `test:browser` command and its CI job.
- `CLAUDE.md`, `CONTRIBUTING.md`: the command.

## Testing

`npm run build`, then `npm run test:browser`. The tests for far steps, collapsed
runs, tall messages, long lines and a session that is still loading fail without
the fix.

## Risks

Scrolling with the keyboard or the scrollbar in the first 200 ms after a step is
still taken back.
