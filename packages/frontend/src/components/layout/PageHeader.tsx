import { clsx } from 'clsx';
import React from 'react';

interface PageHeaderProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /** Render below the title/actions row (filters, tabs, etc.). */
  children?: React.ReactNode;
  className?: string;
  /** Stays below the app bar while the document scrolls. Defaults to true. */
  sticky?: boolean;
}

export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  subtitle,
  actions,
  children,
  className,
  sticky = true,
}) => {
  return (
    <div
      className={clsx(
        'px-[var(--page-gutter)] py-3 sm:py-4',
        sticky && 'bg-bg-surface border-border sticky top-[var(--app-bar-height)] z-20 border-b',
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-heading text-text m-0 text-[22px] leading-tight font-semibold tracking-tight">
            {title}
          </h1>
          {subtitle && <p className="text-text-secondary mt-0.5 text-[13px]">{subtitle}</p>}
        </div>
        {actions && (
          <div className="flex flex-wrap items-center gap-2 sm:flex-shrink-0">{actions}</div>
        )}
      </div>
      {children && <div className="mt-3">{children}</div>}
    </div>
  );
};
