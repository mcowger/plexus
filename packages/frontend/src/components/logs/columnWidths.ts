import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Columns never shrink below their locked width. Space left over in the container
 * is shared between the flexible columns.
 */
export const fitColumnWidths = (
  locked: number[],
  measured: number[],
  flexible: boolean[],
  available: number
) => {
  const next = measured.map((width, i) => Math.max(width, locked[i] ?? 0));
  const spare = Math.max(0, available - next.reduce((sum, width) => sum + width, 0));
  const share = spare / flexible.filter(Boolean).length || 0;
  return { locked: next, applied: next.map((width, i) => (flexible[i] ? width + share : width)) };
};

interface LockedColumnWidthsOptions {
  /** While true nothing is measured, and the next rows are sized from scratch. */
  loading: boolean;
  /** Sizes from scratch when this changes, e.g. the set of visible columns. */
  resetKey: string;
  /** Re-measures, growing only, when any of these change. */
  content: unknown[];
}

/**
 * Sizes a `table-fixed` table to its rows: lets the browser lay it out once per
 * change, reads the column widths, then locks them. Mark flexible columns with
 * `<col data-flex>`; `data-measuring` is set on the table while it is measured.
 */
export const useLockedColumnWidths = ({
  loading,
  resetKey,
  content,
}: LockedColumnWidthsOptions) => {
  const [table, setTable] = useState<HTMLTableElement | null>(null);
  const locked = useRef<number[]>([]);
  const lastResetKey = useRef(resetKey);

  const fit = useCallback(() => {
    const container = table?.parentElement;
    const headers = table?.querySelectorAll('thead th');
    if (!table || !container || !headers) return;

    const cols = Array.from(table.querySelectorAll('col'));
    const { scrollLeft } = container;
    for (const col of cols) col.style.width = '';
    table.toggleAttribute('data-measuring', true);
    table.style.tableLayout = 'auto';
    table.style.width = 'max-content';

    const fitted = fitColumnWidths(
      locked.current,
      Array.from(headers, (th) => Math.ceil(th.getBoundingClientRect().width)),
      cols.map((col) => col.hasAttribute('data-flex')),
      container.clientWidth
    );
    locked.current = fitted.locked;

    table.toggleAttribute('data-measuring', false);
    table.style.tableLayout = '';
    table.style.width = `${fitted.applied.reduce((sum, width) => sum + width, 0)}px`;
    cols.forEach((col, i) => (col.style.width = `${fitted.applied[i]}px`));
    container.scrollLeft = scrollLeft;
  }, [table]);

  useLayoutEffect(() => {
    if (loading || lastResetKey.current !== resetKey) locked.current = [];
    lastResetKey.current = resetKey;
    if (!loading) fit();
  }, [fit, loading, resetKey, ...content]);

  useEffect(() => {
    const container = table?.parentElement;
    if (!container) return;

    let lastWidth = container.clientWidth;
    const observer = new ResizeObserver(() => {
      if (container.clientWidth === lastWidth) return;
      lastWidth = container.clientWidth;
      locked.current = [];
      fit();
    });
    observer.observe(container);
    // Text measured before web fonts load can be too narrow.
    void document.fonts.ready.then(fit);
    return () => observer.disconnect();
  }, [table, fit]);

  return setTable;
};
