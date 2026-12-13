import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export interface CollapsibleProps {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  headerExtra?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}

export function Collapsible({
  title,
  subtitle,
  icon,
  headerExtra,
  defaultOpen = false,
  open,
  onToggle,
  className,
  children,
}: CollapsibleProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;

  const toggle = () => {
    const next = !isOpen;
    if (!isControlled) setInternalOpen(next);
    onToggle?.(next);
  };

  const rootClass = [
    'tv-collapsible',
    isOpen ? 'is-open' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClass}>
      <button
        type="button"
        className="tv-collapsible__header"
        aria-expanded={isOpen}
        onClick={toggle}
      >
        <span className="tv-collapsible__chevron" aria-hidden="true">
          <ChevronRight size={14} />
        </span>
        {icon ? <span className="tv-collapsible__icon">{icon}</span> : null}
        <span className="tv-collapsible__title">{title}</span>
        {subtitle ? <span className="tv-collapsible__subtitle">{subtitle}</span> : null}
        <span className="tv-collapsible__spacer" />
        {headerExtra}
      </button>
      {isOpen ? <div className="tv-collapsible__body">{children}</div> : null}
    </div>
  );
}
