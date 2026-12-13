import { useEffect, useRef, useState } from 'react';

export function shortModel(model: string): string {
  if (model === '<synthetic>') return 'synthetic';
  const stripped = model.replace(/^claude-/, '');
  const m = /^([a-z]+-\d+-\d+)/.exec(stripped);
  return m?.[1] ?? stripped;
}

export interface ModelChipsProps {
  models: string[];
  max?: number;
}

export function ModelChips({ models, max = 3 }: ModelChipsProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (models.length === 0) return null;
  const shown = models.slice(0, max);
  const rest = models.slice(max);

  return (
    <span className="tv-chips">
      {shown.map((m) => (
        <span key={m} className="tv-chip tv-chip--model">
          {shortModel(m)}
        </span>
      ))}
      {rest.length > 0 ? (
        <span className="tv-modelchips__more-wrap" ref={ref}>
          <button
            type="button"
            className="tv-chip tv-chip--model tv-chip--more"
            aria-expanded={open}
            aria-label={`Show ${rest.length} more model${rest.length === 1 ? '' : 's'}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setOpen((o) => !o);
            }}
          >
            +{rest.length}
          </button>
          {open ? (
            <span className="tv-modelchips__pop">
              {rest.map((m) => (
                <span key={m} className="tv-chip tv-chip--model">
                  {shortModel(m)}
                </span>
              ))}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}
