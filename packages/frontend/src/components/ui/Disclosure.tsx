import { clsx } from 'clsx';
import { ChevronRight } from 'lucide-react';
import React, { useState } from 'react';

interface DisclosureProps {
  title: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  extra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export const Disclosure: React.FC<DisclosureProps> = ({
  title,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  extra,
  children,
  className,
}) => {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div className={clsx('border-border border-t', className)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="duration-fast hover:bg-bg-hover flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-2.5 text-left transition-colors focus-visible:-outline-offset-2"
        >
          <ChevronRight
            size={14}
            className={clsx(
              'text-text-muted duration-fast shrink-0 transition-transform',
              open && 'rotate-90'
            )}
          />
          <span className="font-heading text-text min-w-0 text-sm font-medium">{title}</span>
        </button>
        {extra && <div className="max-w-full">{extra}</div>}
      </div>
      {open && <div className="pt-2 pb-4">{children}</div>}
    </div>
  );
};
