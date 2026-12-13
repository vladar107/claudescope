export interface SpinnerProps {
  label?: string;
  size?: 'sm' | 'lg';
}

export function Spinner({ label = 'Loading…', size = 'sm' }: SpinnerProps) {
  return (
    <span className={size === 'lg' ? 'tv-spinner tv-spinner--lg' : 'tv-spinner'} role="status">
      <span className="tv-spinner__circle" aria-hidden="true" />
      {label ? <span>{label}</span> : null}
    </span>
  );
}
