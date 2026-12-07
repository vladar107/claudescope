import { useEffect, useRef, useState } from 'react';

/** One value of a session-list filter, with its project-wide session count. */
export interface FilterOption {
  value: string;
  label: string;
  count: number;
}

export interface FilterGroupProps {
  /** Shown before the buttons ("Machine"); none for the leading agent group. */
  caption?: string;
  ariaLabel: string;
  /** Project-wide counts, never the loaded page: the ranking must not move as filters change. */
  options: FilterOption[];
  selected: string | undefined;
  onSelect: (value: string | undefined) => void;
  /** Values shown inline before the rest collapse into "+N". */
  max?: number;
}

/**
 * Split filter options into the inline buttons and the "+N" overflow. The
 * `max` largest by count show inline; a selected value ranked lower is pinned
 * after them so the active filter is always visible. A rest of one stays
 * inline: "+1" would take the room of the chip it hides.
 */
export function splitFilterOptions(
  options: FilterOption[],
  selected: string | undefined,
  max: number,
): { shown: FilterOption[]; rest: FilterOption[] } {
  const ranked = [...options].sort((a, b) => b.count - a.count);
  const shown = ranked.slice(0, max);
  let rest = ranked.slice(max);
  const pinned = rest.find((o) => o.value === selected);
  if (pinned) {
    shown.push(pinned);
    rest = rest.filter((o) => o !== pinned);
  }
  if (rest.length === 1) return { shown: [...shown, ...rest], rest: [] };
  return { shown, rest };
}

const btnClass = (active: boolean): string =>
  active ? 'tv-filter-group__btn is-active' : 'tv-filter-group__btn';

/**
 * A single-select filter: "All", the top values inline, and the rest behind a
 * "+N" popover (same open/close mechanics as `ModelChips`).
 */
export function FilterGroup({ caption, ariaLabel, options, selected, onSelect, max = 3 }: FilterGroupProps) {
  const [open, setOpen] = useState(false);
  const [refocus, setRefocus] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { shown, rest } = splitFilterOptions(options, selected, max);

  // A pick can leave a rest of one, which unmounts the trigger; focus the picked
  // chip then, so keyboard focus never drops to the page.
  useEffect(() => {
    if (!refocus) return;
    setRefocus(false);
    const target = triggerRef.current ?? groupRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    target?.focus();
  }, [refocus]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setRefocus(true);
      }
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const optionButton = (o: FilterOption, onPick: () => void) => (
    <button
      key={o.value}
      type="button"
      className={btnClass(selected === o.value)}
      aria-pressed={selected === o.value}
      title={o.label}
      onClick={onPick}
    >
      <span className="tv-filter-group__label">{o.label}</span>
      <span className="tv-filter-group__count">{o.count}</span>
    </button>
  );

  return (
    <div className="tv-filter-group" role="group" aria-label={ariaLabel} ref={groupRef}>
      {caption ? <span className="tv-filter-group__caption">{caption}</span> : null}
      <button
        type="button"
        className={btnClass(selected === undefined)}
        aria-pressed={selected === undefined}
        onClick={() => onSelect(undefined)}
      >
        All
      </button>
      {shown.map((o) => optionButton(o, () => onSelect(o.value)))}
      {rest.length > 0 ? (
        <span className="tv-filter-group__more-wrap" ref={wrapRef}>
          <button
            ref={triggerRef}
            type="button"
            className="tv-filter-group__btn"
            aria-expanded={open}
            aria-label={`${ariaLabel}: ${rest.length} more`}
            onClick={() => setOpen((o) => !o)}
          >
            +{rest.length} ▾
          </button>
          {open ? (
            <div className="tv-filter-group__pop">
              {rest.map((o) =>
                optionButton(o, () => {
                  onSelect(o.value);
                  setOpen(false);
                  setRefocus(true);
                }),
              )}
            </div>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
