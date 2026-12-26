import { describe, expect, it } from 'bun:test';

import { fitColumnWidths } from '../columnWidths';

describe('fitColumnWidths', () => {
  it('grows for wider content but never shrinks', () => {
    const { locked } = fitColumnWidths([100, 50], [80, 90], [false, false], 0);
    expect(locked).toEqual([100, 90]);
  });

  it('shares spare space between flexible columns without locking it in', () => {
    const fitted = fitColumnWidths([], [100, 100, 100], [true, false, true], 500);
    expect(fitted.applied).toEqual([200, 100, 200]);
    expect(fitted.locked).toEqual([100, 100, 100]);
  });

  it('keeps natural widths when the table overflows or nothing is flexible', () => {
    expect(fitColumnWidths([], [300, 300], [true, false], 400).applied).toEqual([300, 300]);
    expect(fitColumnWidths([], [100], [false], 400).applied).toEqual([100]);
  });
});
