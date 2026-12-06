import { clsx } from 'clsx';
import { Loader2 } from 'lucide-react';
import React from 'react';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg' | 'icon';
  isLoading?: boolean;
  leftIcon?: React.ReactNode;
}

export const Button: React.FC<ButtonProps> = ({
  children,
  className,
  variant = 'primary',
  size = 'md',
  isLoading,
  leftIcon,
  disabled,
  ...props
}) => {
  return (
    <button
      className={clsx(
        'font-body duration-fast inline-flex cursor-pointer items-center justify-center gap-2 rounded-md border-0 leading-normal font-medium whitespace-nowrap transition-colors select-none disabled:cursor-not-allowed disabled:opacity-50',
        {
          'bg-text text-bg-surface hover:enabled:opacity-85': variant === 'primary',
          'text-text border-border bg-bg-card-2 hover:bg-bg-hover border': variant === 'secondary',
          'text-text-secondary hover:bg-bg-hover hover:text-text bg-transparent':
            variant === 'ghost',
          'bg-danger/10 border-danger/25 hover:bg-danger/15 text-danger border':
            variant === 'danger',
          'gap-1.5 px-2.5 py-1.5 text-xs': size === 'sm',
          'gap-1.5 px-3.5 py-2 text-sm': size === 'md',
          'px-4 py-2.5 text-sm': size === 'lg',
          'h-8 w-8 p-0': size === 'icon',
        },
        className
      )}
      disabled={isLoading || disabled}
      {...props}
    >
      {isLoading && <Loader2 className="animate-spin" size={14} />}
      {!isLoading && leftIcon && <span className="flex items-center">{leftIcon}</span>}
      {children}
    </button>
  );
};
