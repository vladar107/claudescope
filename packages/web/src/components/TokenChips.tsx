import type { MessageUsage } from '@claudescope/shared';

export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs < 1_000_000) return `${(n / 1000).toFixed(abs < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(abs < 10_000_000 ? 1 : 0)}M`;
}

export interface TokenChipsProps {
  usage?: MessageUsage;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  totalOnly?: boolean;
  total?: number;
}

export function TokenChips(props: TokenChipsProps) {
  const input = props.input ?? props.usage?.input_tokens ?? 0;
  const output = props.output ?? props.usage?.output_tokens ?? 0;
  const cacheWrite = props.cacheWrite ?? props.usage?.cache_creation_input_tokens ?? 0;
  const cacheRead = props.cacheRead ?? props.usage?.cache_read_input_tokens ?? 0;

  if (props.totalOnly) {
    const total = props.total ?? input + output + cacheWrite + cacheRead;
    return (
      <span className="tv-chips">
        <span className="tv-chip">
          <span className="tv-chip__label">tok</span>
          <span className="tv-chip__value">{formatCount(total)}</span>
        </span>
      </span>
    );
  }

  return (
    <span className="tv-tok">
      <span className="tv-tok__seg">
        <span className="tv-tok__dot tv-tok__dot--in" />
        {formatCount(input)}
      </span>
      <span className="tv-tok__seg">
        <span className="tv-tok__dot tv-tok__dot--out" />
        {formatCount(output)}
      </span>
      {cacheRead > 0 || cacheWrite > 0 ? (
        <span className="tv-tok__seg tv-tok__seg--cache">
          <span className="tv-tok__dot tv-tok__dot--cache" />
          cache {formatCount(cacheRead)} · {formatCount(cacheWrite)}
        </span>
      ) : null}
    </span>
  );
}
