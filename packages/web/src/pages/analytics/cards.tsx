import type { ReactNode } from 'react';
import { Spinner } from '../../components/index.js';

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="tv-chart-card__control">
      <span className="tv-chart-card__control-label">{label}</span>
      <div className="tv-segmented tv-segmented--sm" role="group" aria-label={label}>
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={value === opt.value ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
            aria-pressed={value === opt.value}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function StatCard({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return (
    <div className="tv-card tv-stat-card">
      <span className="tv-stat-card__label">{label}</span>
      <span className="tv-stat-card__value">{value}</span>
      {sub != null && <span className="tv-stat-card__sub">{sub}</span>}
    </div>
  );
}

export function TokenMiniBar({ input, output, cache }: { input: number; output: number; cache: number }) {
  const total = input + output + cache || 1;
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <span className="tv-tokenbar" aria-hidden="true">
      <span className="tv-tokenbar__seg tv-tokenbar__in" style={{ width: pct(input) }} />
      <span className="tv-tokenbar__seg tv-tokenbar__out" style={{ width: pct(output) }} />
      <span className="tv-tokenbar__seg tv-tokenbar__cache" style={{ width: pct(cache) }} />
    </span>
  );
}

export function ChartCard({
  title,
  hint,
  loading,
  empty,
  actions,
  children,
}: {
  title: string;
  hint?: string;
  loading: boolean;
  empty: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="tv-card tv-chart-card">
      <div className="tv-chart-card__head">
        <div className="tv-chart-card__heading">
          <h2 className="tv-chart-card__title">{title}</h2>
          {hint && <span className="tv-chart-card__hint">{hint}</span>}
        </div>
        {actions && <div className="tv-chart-card__actions">{actions}</div>}
      </div>
      {loading ? (
        <div className="tv-chart-empty">
          <Spinner label="Loading…" />
        </div>
      ) : empty ? (
        <div className="tv-chart-empty">No data for the selected range.</div>
      ) : (
        children
      )}
    </section>
  );
}
