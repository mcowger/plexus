import { clsx } from 'clsx';
import React from 'react';

type BadgeStatus =
  | 'connected'
  | 'disconnected'
  | 'connecting'
  | 'error'
  | 'neutral'
  | 'warning'
  | 'success'
  | 'danger'
  | 'info'
  | 'violet'
  | 'cyan';

interface BadgeProps {
  status: BadgeStatus;
  children: React.ReactNode;
  secondaryText?: string;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
  title?: string;
  style?: React.CSSProperties;
  /** Hide the leading status dot (default shows when secondaryText absent). */
  noDot?: boolean;
}

const statusClasses: Record<BadgeStatus, string> = {
  connected: 'text-success border-success/25 bg-success/10',
  success: 'text-success border-success/25 bg-success/10',
  connecting: 'text-info border-info/25 bg-info/10',
  info: 'text-info border-info/25 bg-info/10',
  disconnected: 'text-text-secondary border-border bg-bg-card-2',
  neutral: 'text-text-secondary border-border bg-bg-card-2',
  error: 'text-danger border-danger/25 bg-danger/10',
  danger: 'text-danger border-danger/25 bg-danger/10',
  warning: 'text-warning border-warning/25 bg-warning/10',
  violet: 'text-primary border-primary/25 bg-primary/10',
  cyan: 'text-cyan border-cyan/25 bg-cyan/10',
};

export const Badge: React.FC<BadgeProps> = ({
  status,
  children,
  secondaryText,
  className,
  onClick,
  title,
  style,
  noDot,
}) => {
  return (
    <div
      onClick={onClick}
      title={title}
      style={style}
      className={clsx(
        'tnum inline-flex items-center gap-1.5 rounded-full border whitespace-nowrap',
        secondaryText ? 'px-2 py-1 text-[11px]' : 'px-2 py-0.5 text-[11px] font-medium',
        onClick && 'duration-fast cursor-pointer transition-opacity hover:opacity-80',
        statusClasses[status],
        className
      )}
    >
      {!noDot && <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-current" />}
      {secondaryText ? (
        <div className="flex flex-col items-start leading-tight">
          <span className="font-semibold">{children}</span>
          <span className="mt-0.5 text-[9px] opacity-70">{secondaryText}</span>
        </div>
      ) : (
        <span className="font-medium">{children}</span>
      )}
    </div>
  );
};
