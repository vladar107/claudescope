# 0116 — Compact project header and machine chip colors

- **Status:** done
- **Date:** 2026-12-07
- **PR:** https://github.com/vladar107/claudescope/pull/169

## Context

The project page spends ~380 px above the first session: title, cwd, an
"Also from" line, four stat tiles, the Sessions | Memory tabs, search + sort,
then one row each for the agent, machine, and started-from filters, then a
"Showing 50 of 97 sessions" line. With sync, more machines and agents make it
taller still.

Two related chip problems surfaced while testing sync:

- The machine chip had no color of its own, so it read like the model chip.
- `.tv-chip--model`, `--sidechain`, `--pr`, and `--compaction` render gray:
  the base `.tv-chip` rule (global.css) lands after browse.css in the bundle
  and wins at equal specificity.

Mockups: the "Claudescope project header — layout options" design canvas,
artboards "A · Compact rows" and "A1 · Top 3 per group + +N popover".

## Goal

The project page reaches the first session in about four rows, each filter
group stays one row however many agents/machines exist, and machine chips
carry a distinct color per machine.

## Decisions

- **Chip cascade fix: two-class selectors** (`.tv-chip.tv-chip--model`), the
  pattern the agent badges already use. Rejected: reordering CSS imports
  (bundle order is not ours to rely on).
- **Machine color by position in `GET /api/machines`** (local first), 4-slot
  outline palette (cyan, pink, lime, tan) avoiding agent/model/sidechain/PR
  hues; a machine not in the list falls back to an id hash. Rejected: a pure id
  hash — two machines collide 1 time in 4.
- **Toolbar via a portal slot.** `ProjectLayout` owns the tab bar and renders an
  empty slot element beside it, passed through the outlet context; the
  Sessions tab portals search, sort, and the result count into it. The Memory
  tab leaves it empty. Rejected: rendering the tabs inside each tab body (the
  tab bar would remount on every switch) and lifting the list state into the
  layout (large move for a layout change).
- **Stats as inline text** (`97 sessions · 2426M tokens · …`) right of the title.
  `SummaryStrip` stays for the Browse page.
- **Filter groups cap at 3 + "+N".** A group shows its 3 largest values by
  session count; the selected value is always shown (pinned after the top 3
  when it ranks lower); the rest open from a "+N ▾" popover that closes on
  outside click, Escape, or a pick. Same popover mechanics as `ModelChips`.
- **One wrapping filter row**: agent (no caption), Machine, From, separated by
  `│`; a group wraps as a whole, never mid-group.

## Approach

Both chunks are done by the orchestrator, in order. They share `browse.css`
and `SessionList.tsx` with the uncommitted part-1 edits, and the whole change
is ~300 lines, so a parallel worker would race the same files for little gain.
(Jev: complex @0.66 and @0.5, both below threshold.)

1. **FilterGroup** — `pages/browse/FilterGroup.tsx` (only the session list uses
   it, styled from `browse.css`):
   ```ts
   interface FilterOption { value: string; label: ReactNode; count: number }
   interface FilterGroupProps {
     caption?: string;           // "Machine", "From"; none for agents
     ariaLabel: string;          // "Filter by agent"
     options: FilterOption[];    // project-wide counts, never the loaded page
     selected: string | undefined;
     onSelect: (value: string | undefined) => void;
     max?: number;               // default 3
   }
   export function splitFilterOptions(options, selected, max): { shown: FilterOption[]; rest: FilterOption[] }
   ```
   - `All` is not counted toward `max`. Options rank by count, ties in input
     order. A selected option outside the top `max` is pinned after them.
   - Collapse only when the rest is 2 or more (after the pin); a rest of one
     shows inline, since "+1" takes the room of the chip it hides.
   - A selected value absent from `options` pins nothing and does not throw.
   - The popover lists the rest by count, with counts; a pick selects, closes,
     and returns focus to the trigger; Escape does the same; outside click
     closes. When a pick leaves a rest of one (the trigger unmounts), focus goes
     to the picked chip. Trigger has `aria-expanded` (no `aria-haspopup`: the
     popover holds plain buttons, not a menu); option buttons
     `aria-pressed`; the group `role="group"` + `aria-label`. The popover is
     absolutely positioned above the list, with no `overflow` ancestor
     clipping it.
   - Test `packages/web/test/filterGroup.test.ts` for `splitFilterOptions`:
     ranking, cap, the pin, rest-of-one stays inline, unknown selection.
     The pin test must fail with the pin removed.
2. **Header, toolbar, filter row** — `ProjectLayout.tsx`, `SessionList.tsx`,
   `ProjectSources.tsx`, `browse.css`. `ProjectLayout` fetches the machine
   list once and passes it to `ProjectSources` and, through the outlet
   context, to the Sessions tab.
   - The layout keeps the toolbar slot element in state (callback ref +
     `useState`) and passes it in the outlet context. The Sessions tab portals
     search, sort, and the count into it from every render path (loading,
     error, empty), so the search input never unmounts while results reload.
   - A group with fewer than 2 options stays hidden, as today; `│` renders only
     between visible groups. Groups wrap as units; a group wider than the row
     wraps inside itself; filter labels truncate at a max width with the full
     name in `title`.
   - The toolbar, the title + stats line, and the cwd + sources line wrap at
     narrow widths instead of overflowing.

## Files affected

- `packages/web/src/pages/browse/FilterGroup.tsx` (new)
- `docs/plans/README.md` — index row
- `packages/web/src/pages/browse/ProjectLayout.tsx` — inline stats, cwd + sources line, toolbar slot
- `packages/web/src/pages/browse/SessionList.tsx` — portal toolbar, FilterGroups, count moves to toolbar
- `packages/web/src/pages/browse/ProjectSources.tsx` — inline with the cwd
- `packages/web/src/pages/browse/browse.css`
- `packages/web/src/components/MachineBadge.tsx`, `styles/global.css`, search/session pages — part 1
- `packages/web/test/filterGroup.test.ts` (new)

## Testing

- `npm run typecheck`, `npm test`.
- Playwright on the claudescope project (dark + light): the first session
  row's top at 1400 px drops from today's offset (measured before the change)
  to under 60% of it; no horizontal scroll at 900 px.
- Typing in search while results reload keeps focus and text.
- A single-machine project renders with no "Also from" and no machine group.
- The popover: a pick closes it, pins the chip, and filters; Escape and an
  outside click close it. Checked with a temporary `max={1}`, reverted before
  commit (the real data has only 3 agents).
- Memory tab still switches and renders, with an empty toolbar slot.

## Risks / open questions

- The portal slot is null on the first render; the toolbar appears one render
  later (the slot lives in state). The tab bar reserves the row height.
- Narrow windows: the toolbar must wrap rather than overflow.
