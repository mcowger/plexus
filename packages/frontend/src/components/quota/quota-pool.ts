import { resolveMeterModelScope } from '@plexus/shared';

import type { Meter, QuotaCheckerInfo } from '../../types/quota';
import type { SubscriptionPool } from './pool-types';

/** All percentages are 0-100, as a share of the whole pool's capacity for that window. */
export interface PoolWindow {
  label: string;
  key: string;
  /** Confirmed usage; members with unknown readings add nothing. `null` when none is known. */
  used: number | null;
  /** Confirmed capacity usable right now; excludes blocked and unknown capacity. */
  available: number | null;
  /** `meter` is absent when the member's reading for this window can't be trusted. */
  segments: {
    checkerId: string;
    meter?: Meter;
    share: number;
    blocked: boolean;
    percent: number | null;
  }[];
  /** Future increases in usable capacity, assuming nothing is used in the meantime. */
  refills: { at: number; available: number }[];
  outlook: 'unknown' | 'exhausted' | 'lasts' | { fullAt: number };
}

export interface PoolSummary {
  /** Members with at least one exhausted general (unscoped) window. */
  exhausted: number;
  /** Members with a missing, failed or stale reading. */
  unavailable: number;
  windows: PoolWindow[];
}

const UNIT_MS: Record<string, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

/** Windows are comparable when they cover the same duration and restrict the same thing. */
function compatibilityKey(meter: Meter): string {
  const { periodValue, periodUnit } = meter;
  let period = meter.key;
  if (periodValue && periodUnit) {
    const ms = UNIT_MS[periodUnit];
    period = ms ? `${periodValue * ms}ms` : `${periodValue} ${periodUnit}`;
  }
  const scope = resolveMeterModelScope(meter) ?? (meter.scope ? meter.key : '');
  return JSON.stringify([period, meter.unit, meter.scope, scope, meter.group]);
}

const resetTime = (meter: Meter): number => (meter.resetsAt ? Date.parse(meter.resetsAt) : NaN);

/** Fraction (0-1) of the allowance used, or `null` if the meter doesn't say. */
function usedFraction(meter: Meter): number | null {
  const { utilizationPercent, used, remaining, limit } = meter;
  let fraction: number | null = null;
  if (typeof utilizationPercent === 'number') fraction = utilizationPercent / 100;
  else if (limit && used !== undefined) fraction = used / limit;
  else if (limit && remaining !== undefined) fraction = 1 - remaining / limit;
  else if (meter.status === 'exhausted') fraction = 1;
  return fraction === null || !Number.isFinite(fraction)
    ? null
    : Math.min(1, Math.max(0, fraction));
}

function isExhausted(meter: Meter, threshold: number): boolean {
  const utilization = meter.utilizationPercent;
  return (
    (typeof utilization === 'number' && utilization >= (meter.exhaustionThreshold ?? threshold)) ||
    (meter.status === 'exhausted' && meter.exhaustionThreshold === undefined)
  );
}

export function calculatePool(
  pool: SubscriptionPool,
  quotas: QuotaCheckerInfo[],
  now: number
): PoolSummary {
  let exhausted = 0;
  let unavailable = 0;
  const ambiguous = new Set<string>();

  const members = pool.members.map(({ checkerId, weight }) => {
    const quota = quotas.find((q) => q.checkerId === checkerId);
    const known = !!quota && quota.success && !quota.stale;
    const meters = quota?.meters.filter((m) => m.kind === 'allowance') ?? [];
    const threshold = quota?.exhaustionThreshold ?? 99;
    const blockers = known
      ? meters.filter(
          (m) =>
            !(resetTime(m) <= now) &&
            m.scope !== 'model' &&
            !resolveMeterModelScope(m) &&
            isExhausted(m, threshold)
        )
      : [];
    if (!known) unavailable++;
    if (blockers.length > 0) exhausted++;

    const seen = new Set<string>();
    for (const meter of meters) {
      const key = compatibilityKey(meter);
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
    const checkedAt = quota?.checkedAt ? Date.parse(quota.checkedAt) : now;
    return { checkerId, weight, known, meters, blockers, checkedAt, threshold };
  });

  // One checker reporting several windows of a kind (e.g. daily tokens and daily
  // images) means they're different resources, so they only match by meter key.
  const windowKey = (meter: Meter) => {
    const key = compatibilityKey(meter);
    return ambiguous.has(key) ? `${key}:${meter.key}` : key;
  };

  const labels = new Map<string, string>();
  for (const member of members) {
    for (const meter of member.meters) {
      const key = windowKey(meter);
      if (!labels.has(key)) labels.set(key, meter.label);
    }
  }

  const windows = Array.from(labels, ([key, label]): PoolWindow => {
    // An unreadable member might have this window, so its capacity stays in the total.
    const entries = members.flatMap((member) => {
      const meter = member.meters.find((m) => windowKey(m) === key);
      if (!meter && (member.known || member.meters.length)) return [];
      return [{ member, meter }];
    });

    const unit = entries[0]?.meter?.unit;
    const useLimits =
      unit !== 'percentage' &&
      entries.every(({ meter }) => meter?.unit === unit && (meter?.limit ?? 0) > 0);
    const sizes = entries.map(({ member, meter }) => (useLimits ? meter!.limit! : member.weight));
    const total = sizes.reduce((sum, size) => sum + size, 0);

    let used: number | null = null;
    let available: number | null = null;
    let rate = 0;
    let projectedSinceCheck = 0;
    let hasPace = true;
    let forecastCapacity = 0;
    let firstReset = Infinity;
    const readings: { share: number; fraction: number; meter: Meter; blockers: Meter[] }[] = [];
    const segments = entries.map(({ member, meter: snapshot }, i) => {
      // Keep the plan size, but never use stale or expired consumption as current data.
      const meter =
        member.known && snapshot && !(resetTime(snapshot) <= now) ? snapshot : undefined;
      const share = total > 0 ? (sizes[i]! / total) * 100 : 0;
      const fraction = meter ? usedFraction(meter) : null;
      const blocked =
        !!meter && member.blockers.some((b) => b !== meter || (fraction !== null && fraction < 1));
      if (meter && fraction !== null) {
        used = (used ?? 0) + share * fraction;
        available = (available ?? 0) + (blocked ? 0 : share * (1 - fraction));
        readings.push({ share, fraction, meter, blockers: member.blockers });
        if (!blocked && fraction < 1) {
          const ceiling = Math.min(100, meter.exhaustionThreshold ?? member.threshold) / 100;
          forecastCapacity += share * Math.max(0, ceiling - fraction);
          const reset = resetTime(meter);
          if (reset > now) firstReset = Math.min(firstReset, reset);
          // An unused rolling window without a reset contributes capacity but no demand.
          const duration = reset - member.checkedAt;
          if (!meter.projection || !(duration > 0)) {
            if (fraction > 0 || meter.resetsAt) hasPace = false;
          } else {
            const demand = Math.max(0, meter.projection.percentAtReset / 100 - fraction);
            const memberRate = (share * demand) / duration;
            rate += memberRate;
            projectedSinceCheck += memberRate * Math.max(0, now - member.checkedAt);
          }
        }
      }
      return {
        checkerId: member.checkerId,
        meter,
        share,
        blocked,
        percent: fraction === null ? null : fraction * 100,
      };
    });

    // A blocker without a reset time never clears: `NaN <= at` is false.
    const usableAt = (at: number) =>
      readings.reduce((sum, { share, fraction, meter, blockers }) => {
        if (!blockers.every((b) => resetTime(b) <= at)) return sum;
        return sum + share * (resetTime(meter) <= at ? 1 : 1 - fraction);
      }, 0);

    const times = new Set<number>();
    for (const { meter, blockers } of readings) {
      for (const m of [meter, ...blockers]) {
        const at = resetTime(m);
        if (at > now) times.add(at);
      }
    }
    const refills: PoolWindow['refills'] = [];
    let previous: number = available ?? 0;
    for (const at of [...times].sort((a, b) => a - b)) {
      const usable = usableAt(at);
      // Tolerance keeps floating-point noise from showing up as a refill.
      if (usable - previous > 1e-9) {
        refills.push({ at, available: usable });
        previous = usable;
      }
    }

    let outlook: PoolWindow['outlook'] = 'unknown';
    if (available !== null && readings.length === entries.length) {
      if (available === 0) outlook = 'exhausted';
      else if (hasPace && (refills[0] || Number.isFinite(firstReset))) {
        const fullAt = rate > 0 ? now + (forecastCapacity - projectedSinceCheck) / rate : Infinity;
        outlook = fullAt < (refills[0]?.at ?? firstReset) ? { fullAt } : 'lasts';
      }
    }
    return { key, label, used, available, segments, refills, outlook };
  });

  return { exhausted, unavailable, windows };
}
