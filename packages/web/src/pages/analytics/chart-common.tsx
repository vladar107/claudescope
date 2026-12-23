import type { ReactNode } from 'react';
import type { ResolvedTheme } from '../../theme/ThemeProvider.js';
import { agentIdentity } from '../../agents.js';
import { formatCost, formatCount } from './format.js';

export interface ChartColors {
  input: string;
  output: string;
  cacheWrite: string;
  cacheRead: string;
  cost: string;
  grid: string;
  axis: string;
  cursor: string;
}

const DARK_COLORS: ChartColors = {
  input: '#58a6ff',
  output: '#bc8cff',
  cacheWrite: '#3fb950',
  cacheRead: '#2ea043',
  cost: '#d29922',
  grid: '#2a3038',
  axis: '#9aa6b2',
  cursor: '#ffffff0a',
};
const LIGHT_COLORS: ChartColors = {
  input: '#0969da',
  output: '#8250df',
  cacheWrite: '#1a7f37',
  cacheRead: '#2da44e',
  cost: '#9a6700',
  grid: '#d0d7de',
  axis: '#656d76',
  cursor: '#0000000a',
};

export function getChartColors(theme: ResolvedTheme): ChartColors {
  return theme === 'light' ? LIGHT_COLORS : DARK_COLORS;
}

export function agentColor(connectorId: string, theme: ResolvedTheme): string {
  const c = agentIdentity(connectorId);
  if (!c) return getChartColors(theme).axis;
  return theme === 'light' ? c.light : c.dark;
}

export function axisTick(colors: ChartColors): { fill: string; fontSize: number } {
  return { fill: colors.axis, fontSize: 11 };
}

export interface TooltipDatum {
  label: string;
  value: ReactNode;
  color?: string;
}

export function TooltipCard({
  title,
  subtitle,
  rows,
}: {
  title: string;
  subtitle?: ReactNode;
  rows: TooltipDatum[];
}) {
  return (
    <div className="tv-chart-tooltip">
      <div className="tv-chart-tooltip__label">{title}</div>
      {subtitle != null && subtitle !== '' && (
        <div className="tv-chart-tooltip__sub">{subtitle}</div>
      )}
      {rows.map((r, i) => (
        <div className="tv-chart-tooltip__row" key={i}>
          <span className="tv-chart-tooltip__row-label">
            {r.color && (
              <span className="tv-chart-tooltip__swatch" style={{ background: r.color }} />
            )}
            {r.label}
          </span>
          <span className="tv-chart-tooltip__row-value">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

export { formatCost, formatCount };
