export type MeterKind = 'balance' | 'allowance';

export type PeriodUnit = 'minute' | 'hour' | 'day' | 'week' | 'month';

export type PeriodCycle = 'fixed' | 'rolling';

export type Utilization = number | 'unknown' | 'not_applicable';

export type MeterStatus = 'ok' | 'warning' | 'critical' | 'exhausted';

export interface MeterProjection {
  /** Estimated utilization when the window resets; may exceed 100. */
  percentAtReset: number;
  /** ISO-8601 estimated run-out time; set only when running out before the reset is likely. */
  fullAt?: string;
}

export interface Meter {
  // Identity
  key: string;
  label: string;
  group?: string;
  scope?: string;

  // Classification
  kind: MeterKind;
  unit: string;

  // Values
  limit?: number;
  used?: number;
  remaining?: number;
  utilizationPercent: Utilization;

  // Period (only for allowance)
  periodValue?: number;
  periodUnit?: PeriodUnit;
  periodCycle?: PeriodCycle;
  resetsAt?: string; // ISO-8601
  projection?: MeterProjection;

  // Status
  status: MeterStatus;

  // Cooldown gating
  exhaustionThreshold?: number;
  modelScope?: string;
}

export interface MeterCheckResult {
  checkerId: string;
  checkerType: string;
  provider: string;
  checkedAt: string; // ISO-8601 timestamp represented by this result.
  success: boolean; // A successful snapshot is available; it may be stale.
  stale?: boolean; // The most recent check failed; meters are from the last successful check.
  error?: string; // Latest check error; can be present alongside success when stale.
  meters: Meter[];
}
