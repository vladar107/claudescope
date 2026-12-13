import type { ReactNode } from 'react';

export interface SummaryItem {
  label: string;
  value: ReactNode;
}

export function SummaryStrip({ items }: { items: SummaryItem[] }) {
  return (
    <div className="tv-summary">
      {items.map((it) => (
        <div key={it.label} className="tv-summary__tile">
          <span className="tv-summary__label">{it.label}</span>
          <span className="tv-summary__value">{it.value}</span>
        </div>
      ))}
    </div>
  );
}
