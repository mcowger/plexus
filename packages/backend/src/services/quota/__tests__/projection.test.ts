import { describe, expect, it } from 'bun:test';

import type { Meter } from '../../../types/meter';
import { getProjectionWindow, projectUtilization, type UtilizationSample } from '../projection';

const MINUTE = 60_000;
const NOW = Date.parse('2026-06-10T12:00:00Z');

const meter = (overrides: Partial<Meter> = {}): Meter => ({
  key: 'five_hour',
  label: '5-hour',
  kind: 'allowance',
  unit: 'percentage',
  utilizationPercent: 50,
  status: 'ok',
  periodValue: 5,
  periodUnit: 'hour',
  periodCycle: 'rolling',
  resetsAt: new Date(NOW + 120 * MINUTE).toISOString(),
  ...overrides,
});

// Ten-minute readings ending at NOW.
const readings = (percents: number[]): UtilizationSample[] =>
  percents.map((percent, index) => ({
    checkedAtMs: NOW - (percents.length - 1 - index) * 10 * MINUTE,
    percent,
  }));

const project = (percents: number[], overrides: Partial<Meter> = {}) =>
  projectUtilization(getProjectionWindow(meter(overrides), NOW)!, readings(percents));

describe('quota projection', () => {
  it('estimates a run-out time when steady usage will not last until reset', () => {
    const projection = project([20, 30, 40, 50, 60]);

    expect(projection!.percentAtReset).toBeGreaterThan(120);
    const minutesLeft = (Date.parse(projection!.fullAt!) - NOW) / MINUTE;
    expect(minutesLeft).toBeGreaterThan(30);
    // True rate gives 40 minutes; the EMA is still catching up from the lower average.
    expect(minutesLeft).toBeLessThan(70);
  });

  it('does not raise the alarm on a single burst', () => {
    const projection = project([20, 20, 20, 20, 60]);

    expect(projection!.percentAtReset).toBeGreaterThan(120);
    expect(projection!.fullAt).toBeUndefined();
  });

  it('fades the estimate once usage stops', () => {
    const busy = project([20, 30, 40, 50, 60])!;
    const idle = project([20, 30, 40, 50, 60, 60, 60, 60, 60, 60, 60, 60])!;

    expect(idle.percentAtReset).toBeLessThan(busy.percentAtReset);
    expect(idle.fullAt).toBeUndefined();
  });

  it('never projects below the current reading', () => {
    expect(project([40, 30, 20])!.percentAtReset).toBeGreaterThanOrEqual(20);
  });

  it('projects nothing from a single reading', () => {
    expect(project([50])).toBeNull();
  });

  it.each([
    ['is exhausted', { utilizationPercent: 100 }],
    ['has no reset time', { resetsAt: undefined }],
    ['has already reset', { resetsAt: new Date(NOW - MINUTE).toISOString() }],
    ['is a balance', { kind: 'balance' as const }],
  ])('has no window when the meter %s', (_, overrides) => {
    expect(getProjectionWindow(meter(overrides), NOW)).toBeNull();
  });

  it('starts a quarterly window three calendar months before the reset', () => {
    const window = getProjectionWindow(
      meter({ periodValue: 3, periodUnit: 'month', resetsAt: '2027-03-13T00:00:00Z' }),
      Date.parse('2026-12-23T00:00:00Z')
    );

    expect(new Date(window!.startMs).toISOString()).toBe('2026-12-13T00:00:00.000Z');
  });
});
