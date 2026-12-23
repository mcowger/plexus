import type { Meter, MeterProjection, PeriodUnit } from '../../types/meter';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Tuned against recorded snapshots: these trade missed run-outs against false alarms.
const SHORT_WINDOW_MAX_MS = 6 * HOUR_MS;
const DAILY_WINDOW_MAX_MS = 36 * HOUR_MS;
const SHORT_HALF_LIFE_MS = 30 * MINUTE_MS;
const DAILY_HALF_LIFE_MS = 2 * HOUR_MS;
const LONG_HALF_LIFE_MS = DAY_MS;
const AT_RISK_MIN_USED_PERCENT = 20;
const AT_RISK_MIN_PROJECTED_PERCENT = 120;
// Older samples carry under 1% of the EMA weight.
const LOOKBACK_HALF_LIVES = 7;

const FIXED_UNIT_MS: Record<Exclude<PeriodUnit, 'month'>, number> = {
  minute: MINUTE_MS,
  hour: HOUR_MS,
  day: DAY_MS,
  week: 7 * DAY_MS,
};

export interface UtilizationSample {
  checkedAtMs: number;
  percent: number;
}

export interface ProjectionWindow {
  startMs: number;
  resetsAtMs: number;
  halfLifeMs: number;
  blendWithAverage: boolean;
  /** Earliest snapshot that can still influence the estimate. */
  sampleSinceMs: number;
}

export function getProjectionWindow(meter: Meter, checkedAtMs: number): ProjectionWindow | null {
  const { kind, utilizationPercent, periodValue, periodUnit, resetsAt } = meter;
  if (kind !== 'allowance' || typeof utilizationPercent !== 'number') return null;
  if (utilizationPercent >= 100 || !periodValue || !periodUnit || !resetsAt) return null;

  const resetsAtMs = Date.parse(resetsAt);
  if (!(resetsAtMs > checkedAtMs)) return null;

  let startMs: number;
  if (periodUnit === 'month') {
    const start = new Date(resetsAtMs);
    start.setUTCMonth(start.getUTCMonth() - periodValue);
    startMs = start.getTime();
  } else {
    startMs = resetsAtMs - periodValue * FIXED_UNIT_MS[periodUnit];
  }

  const lengthMs = resetsAtMs - startMs;
  const halfLifeMs =
    lengthMs <= SHORT_WINDOW_MAX_MS
      ? SHORT_HALF_LIFE_MS
      : lengthMs <= DAILY_WINDOW_MAX_MS
        ? DAILY_HALF_LIFE_MS
        : LONG_HALF_LIFE_MS;

  return {
    startMs,
    resetsAtMs,
    halfLifeMs,
    blendWithAverage: lengthMs > DAILY_WINDOW_MAX_MS,
    sampleSinceMs: Math.max(startMs, checkedAtMs - LOOKBACK_HALF_LIVES * halfLifeMs),
  };
}

/**
 * Extrapolates the current window's usage to its reset.
 * `samples` must be ascending and end with the current reading.
 */
export function projectUtilization(
  window: ProjectionWindow,
  samples: readonly UtilizationSample[]
): MeterProjection | null {
  if (samples.length < 2) return null;

  const { startMs, resetsAtMs, halfLifeMs, blendWithAverage } = window;
  const averageRate = ({ checkedAtMs, percent }: UtilizationSample) =>
    checkedAtMs > startMs ? percent / (checkedAtMs - startMs) : null;

  let previous = samples[0]!;
  let ema = averageRate(previous);
  let rate = 0;
  let atRisk = false;
  let wasAtRisk = false;

  for (let i = 1; i < samples.length; i++) {
    const sample = samples[i]!;
    const elapsedMs = sample.checkedAtMs - previous.checkedAtMs;
    if (elapsedMs <= 0) continue;

    const intervalRate = Math.max(0, sample.percent - previous.percent) / elapsedMs;
    ema =
      ema === null
        ? intervalRate
        : ema + (1 - 2 ** (-elapsedMs / halfLifeMs)) * (intervalRate - ema);
    previous = sample;

    const average = blendWithAverage ? averageRate(sample) : null;
    rate = average === null ? ema : (ema + average) / 2;
    wasAtRisk = atRisk;
    atRisk =
      sample.percent >= AT_RISK_MIN_USED_PERCENT &&
      sample.percent + rate * (resetsAtMs - sample.checkedAtMs) >= AT_RISK_MIN_PROJECTED_PERCENT;
  }

  const percentAtReset = previous.percent + rate * (resetsAtMs - previous.checkedAtMs);
  // Requiring two consecutive readings keeps a single burst from raising the alarm.
  if (!(atRisk && wasAtRisk)) return { percentAtReset };

  return {
    percentAtReset,
    fullAt: new Date(previous.checkedAtMs + (100 - previous.percent) / rate).toISOString(),
  };
}
