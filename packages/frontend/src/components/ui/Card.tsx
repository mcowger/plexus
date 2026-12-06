import { clsx } from 'clsx';
import React from 'react';

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  title?: string;
  extra?: React.ReactNode;
  /** Use a minimal variant with less padding. */
  dense?: boolean;
  /** Remove default body padding so caller can control layout. */
  flush?: boolean;
}

export const Card: React.FC<CardProps> = ({
  title,
  extra,
  children,
  className,
  dense,
  flush,
  ...props
}) => {
  return (
    <div data-ui-card className={clsx('max-w-full min-w-0', className)} {...props}>
      {(title || extra) && (
        <div
          data-ui-card-header
          className={clsx(
            // flex-wrap so a long `extra` (e.g. "Analyze Concurrency" + auto-refresh
            // status) drops to its own line on narrow viewports instead of
            // overflowing the card.
            'border-border flex flex-wrap items-start justify-between gap-2 border-t sm:items-center sm:gap-3',
            dense ? 'pt-2' : 'pt-3'
          )}
        >
          {title && (
            <h3 className="font-heading text-text m-0 min-w-0 truncate text-[13px] leading-tight font-semibold sm:text-sm">
              {title}
            </h3>
          )}
          {extra && (
            <div className="flex max-w-full min-w-0 flex-wrap items-center justify-start gap-2 sm:justify-end">
              {extra}
            </div>
          )}
        </div>
      )}
      {!flush && (
        <div data-ui-card-body className={clsx('max-w-full', dense ? 'py-2' : 'pt-3 pb-4')}>
          {children}
        </div>
      )}
      {flush && (
        <div data-ui-card-body className="max-w-full">
          {children}
        </div>
      )}
    </div>
  );
};
