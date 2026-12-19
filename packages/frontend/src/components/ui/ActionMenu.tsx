import { clsx } from 'clsx';
import { MoreVertical } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ActionMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
}

interface ActionMenuProps {
  items: ActionMenuItem[];
  label: string;
  className?: string;
}

const ITEM_HEIGHT = 40;
const MENU_PADDING = 8;
const MENU_GAP = 4;

/**
 * Overflow (⋮) menu. Rendered in a portal with fixed positioning so it is not
 * clipped by scrolling dialog bodies; sits above Modal (z-[410]).
 */
export const ActionMenu: React.FC<ActionMenuProps> = ({ items, label, className }) => {
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = position !== null;

  useEffect(() => {
    if (!open) return;
    const close = () => setPosition(null);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close();
    };
    // A parent Modal listens for Escape on document (bubble phase) and would
    // close itself too. Intercept in the capture phase so only the menu closes.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      e.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setPosition(null);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuHeight = items.length * ITEM_HEIGHT + MENU_PADDING;
    const fitsBelow = rect.bottom + MENU_GAP + menuHeight <= window.innerHeight;
    setPosition({
      top: fitsBelow ? rect.bottom + MENU_GAP : Math.max(0, rect.top - MENU_GAP - menuHeight),
      right: window.innerWidth - rect.right,
    });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        className={clsx(
          'text-text-secondary hover:text-text hover:bg-bg-hover flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-sm transition-colors',
          className
        )}
      >
        <MoreVertical size={16} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className="bg-bg-card border-border-glass fixed z-[420] w-52 rounded-md border py-1 shadow-xl"
            style={{ top: position.top, right: position.right }}
          >
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setPosition(null);
                  item.onSelect();
                }}
                className={clsx(
                  'hover:bg-bg-hover flex h-10 w-full items-center px-3 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent',
                  item.danger ? 'text-danger' : 'text-text'
                )}
              >
                {item.label}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
};
