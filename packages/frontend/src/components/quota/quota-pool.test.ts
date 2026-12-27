import { describe, expect, test } from 'bun:test';

import type { Meter, QuotaCheckerInfo } from '../../types/quota';
import { calculatePool } from './quota-pool';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(NOW + hours * HOUR).toISOString();

function meter(used: number, resetHours?: number, extra: Partial<Meter> = {}): Meter {
  return {
    key: 'five_hour',
    label: '5-hour',
    kind: 'allowance',
    unit: 'percentage',
    utilizationPercent: used,
    status: used >= 100 ? 'exhausted' : 'ok',
    periodValue: 5,
    periodUnit: 'hour',
    resetsAt: resetHours === undefined ? undefined : inHours(resetHours),
    ...extra,
  };
}

const weekly = (used: number, resetHours?: number, extra: Partial<Meter> = {}) =>
  meter(used, resetHours, {
    key: 'weekly',
    label: 'Weekly',
    periodValue: 7,
    periodUnit: 'day',
    ...extra,
  });

function calculate(...quotas: (Meter[] | Partial<QuotaCheckerInfo>)[]) {
  const infos = quotas.map((quota, i) => ({
    checkerId: `c${i}`,
    success: true,
    checkedAt: inHours(0),
    exhaustionThreshold: 100,
    ...(Array.isArray(quota) ? { meters: quota } : { meters: [], ...quota }),
  }));
  return calculatePool(
    {
      id: 'p',
      name: 'Pool',
      expanded: true,
      members: infos.map((info) => ({ checkerId: info.checkerId, weight: 1 })),
    },
    infos,
    NOW
  );
}

describe('calculatePool', () => {
  test('compares pooled demand with the next usable refill, not individual exhaustion', () => {
    const fast = meter(50, 4, { projection: { percentAtReset: 250, fullAt: inHours(1) } });
    const slow = meter(50, 4, { projection: { percentAtReset: 50 } });
    expect(calculate([fast], [slow]).windows[0]!.outlook).toEqual({ fullAt: NOW + 2 * HOUR });
    expect(calculate([fast], [weekly(100, 12), meter(0, 4)]).windows[0]!.outlook).toEqual({
      fullAt: NOW + HOUR,
    });
    expect(calculate([fast], [meter(100, 0.5)]).windows[0]!.outlook).toBe('lasts');
    expect(calculate([fast], [meter(10, 4)]).windows[0]!.outlook).toBe('unknown');
    expect(calculate([meter(100, 4)]).windows[0]!.outlook).toBe('exhausted');
  });

  test('shows separate refills and excludes the weekly-blocked account from usable capacity', () => {
    const result = calculate([meter(25, 3), weekly(56, 103)], [meter(0), weekly(100, 27)]);
    const [short, long] = result.windows;
    expect(short).toMatchObject({ used: 12.5, available: 37.5 });
    expect(long!.used).toBeCloseTo(78);
    expect(long!.available).toBeCloseTo(22);
    expect(long!.refills.map((r) => [r.at, Math.round(r.available)])).toEqual([
      [NOW + 27 * HOUR, 72],
      [NOW + 103 * HOUR, 100],
    ]);
  });

  test('percentage allowances use relative plan weights even with nominal limits of 100', () => {
    const { windows } = calculatePool(
      {
        id: 'p',
        name: 'Pool',
        expanded: false,
        members: [
          { checkerId: 'a', weight: 1 },
          { checkerId: 'b', weight: 4 },
        ],
      },
      [
        { checkerId: 'a', success: true, meters: [meter(100, 1, { limit: 100 })] },
        { checkerId: 'b', success: true, meters: [meter(0, 1, { limit: 100 })] },
      ],
      NOW
    );
    expect(windows[0]).toMatchObject({ used: 20, available: 80 });
  });
  test('an exhausted general window blocks other windows until it resets', () => {
    const result = calculate([meter(20, 1), weekly(100, 10)], [meter(40, 10), weekly(0)]);
    const short = result.windows[0]!;

    expect(result.exhausted).toBe(1);
    expect(short.available).toBe(30);
    expect(short.segments.map((s) => s.blocked)).toEqual([true, false]);
    // c0's own reset at +1h frees nothing; both members recover together at +10h.
    expect(short.refills).toEqual([{ at: NOW + 10 * HOUR, available: 100 }]);
  });

  test('a blocker with no reset time never refills', () => {
    const result = calculate([meter(50, 1), weekly(100)]);
    expect(result.windows[0]!.refills).toEqual([]);
  });

  test('scoped exhaustion does not block general windows', () => {
    const result = calculate([
      meter(20, 1),
      weekly(100, 10, { scope: 'model', modelScope: 'opus' }),
    ]);
    expect(result.exhausted).toBe(0);
    expect(result.windows[0]!.available).toBe(80);
  });

  test('untrustworthy readings keep their share but are never counted as capacity', () => {
    const result = calculate(
      [meter(50, 1)],
      { stale: true, meters: [meter(0)] },
      { success: false },
      [meter(100, -1)]
    );
    const window = result.windows[0]!;

    expect(result).toMatchObject({ exhausted: 0, unavailable: 2 });
    expect(window.segments.map((s) => [s.share, !!s.meter])).toEqual([
      [25, true],
      [25, false],
      [25, false],
      [25, false],
    ]);
    expect(window).toMatchObject({ used: 12.5, available: 12.5 });
  });

  test('reports null rather than zero when nothing is known', () => {
    const result = calculate([meter(0, undefined, { utilizationPercent: 'unknown' })]);
    expect(result.windows[0]).toMatchObject({ used: null, available: null });
  });

  test('weighs by real limits only when every member has one', () => {
    const requests = (limit: number) => meter(50, 1, { unit: 'requests', limit });
    const shares = (...quotas: Meter[][]) =>
      calculate(...quotas).windows[0]!.segments.map((s) => s.share);

    expect(shares([requests(300)], [requests(100)])).toEqual([75, 25]);
    expect(
      calculate([requests(300)], [meter(50, 1)]).windows.map((w) => w.segments.length)
    ).toEqual([1, 1]);
    const stale = calculate([requests(300)], { stale: true, meters: [requests(100)] }).windows[0]!;
    expect(stale.segments.map((s) => s.share)).toEqual([75, 25]);
    expect(stale.available).toBe(37.5);
    expect(stale.outlook).toBe('unknown');
  });

  test('separates different models even on legacy snapshots without modelScope', () => {
    const scoped = (model: string) =>
      weekly(50, 24, { scope: 'model', key: `weekly_model_${model}` });
    expect(calculate([scoped('opus')], [scoped('fable')]).windows).toHaveLength(2);
    expect(
      calculate([{ ...scoped('opus'), modelScope: 'opus' }], [scoped('opus')]).windows
    ).toHaveLength(1);
  });

  test('uses scheduler thresholds and only exempts model-specific gates', () => {
    expect(calculate([meter(10), weekly(100, 2, { exhaustionThreshold: 101 })]).exhausted).toBe(0);
    expect(calculate([meter(10), weekly(85, 2, { exhaustionThreshold: 85 })]).exhausted).toBe(1);
    expect(
      calculate({ exhaustionThreshold: 90, meters: [meter(90, 2, { scope: 'surface' })] }).exhausted
    ).toBe(1);
    expect(calculate({ exhaustionThreshold: undefined, meters: [meter(99, 2)] }).exhausted).toBe(1);
  });

  test('accounts for the age of the sample and time to the routing threshold', () => {
    const result = calculate({
      checkedAt: inHours(-1),
      exhaustionThreshold: 90,
      meters: [meter(50, 3, { projection: { percentAtReset: 130 } })],
    });
    expect(result.windows[0]!.outlook).toEqual({ fullAt: NOW + HOUR });
  });

  test('idle capacity does not hide active forecasts or invent pace when all data is missing', () => {
    const active = meter(50, 4, { projection: { percentAtReset: 150 } });
    expect(calculate([active], [meter(0)]).windows[0]!.outlook).toBe('lasts');
    expect(
      calculate([meter(0, 4, { projection: { percentAtReset: 0 } })]).windows[0]!.outlook
    ).toBe('lasts');
    expect(calculate([meter(0)]).windows[0]!.outlook).toBe('unknown');
  });

  test('keeps a checker with two windows of the same period apart', () => {
    const result = calculate([weekly(10, 1, { key: 'tokens' }), weekly(90, 1, { key: 'images' })]);
    expect(result.windows.map((w) => w.used)).toEqual([10, 90]);
  });
});
