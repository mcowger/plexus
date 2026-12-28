import { clsx } from 'clsx';
import { Check, X } from 'lucide-react';
import React from 'react';

import { useNow } from '../../hooks/useNow';
import { useCurrency } from '../../lib/CurrencyContext';
import { countdownTickMs, formatResetCountdown } from '../../lib/format';
import type { Meter, MeterStatus } from '../../types/quota';
import { formatMeterValue } from './MeterValue';

interface AllowanceMeterRowProps {
  meter: Meter;
  compact?: boolean;
  /** Show the share left instead of the share used. */
  showRemaining?: boolean;
  onClick?: () => void;
}

function periodLabel(meter: Meter): string {
  if (!meter.periodValue || !meter.periodUnit) return '';
  const cycle = meter.periodCycle === 'rolling' ? 'rolling' : 'fixed';
  const unit =
    meter.periodUnit === 'hour'
      ? 'h'
      : meter.periodUnit === 'day'
        ? 'd'
        : meter.periodUnit === 'minute'
          ? 'min'
          : meter.periodUnit === 'week'
            ? 'wk'
            : 'mo';
  return `${meter.periodValue}${unit} ${cycle}`;
}

export function statusColor(status: MeterStatus): string {
  switch (status) {
    case 'exhausted':
    case 'critical':
      return 'bg-danger';
    case 'warning':
      return 'bg-warning';
    default:
      return 'bg-success';
  }
}

export const AllowanceMeterRow: React.FC<AllowanceMeterRowProps> = ({
  meter,
  compact,
  showRemaining,
  onClick,
}) => {
  const { currency, rate, symbol } = useCurrency();
  const resetsAtMs = meter.resetsAt ? new Date(meter.resetsAt).getTime() : NaN;
  const now = useNow(Number.isFinite(resetsAtMs) ? countdownTickMs(resetsAtMs - Date.now()) : null);
  const reset = formatResetCountdown(meter.resetsAt, now);

  const utilNum = typeof meter.utilizationPercent === 'number' ? meter.utilizationPercent : null;
  const pct = utilNum !== null ? Math.max(0, Math.min(100, utilNum)) : null;
  const shownPct = pct !== null && showRemaining ? 100 - pct : pct;
  const period = periodLabel(meter);

  const timeLeft = formatResetCountdown(meter.projection?.fullAt, now)?.short;
  const exhausted = pct !== null && pct >= 100;
  const lasts = !exhausted && !timeLeft;
  const outlook =
    exhausted && reset
      ? 'Used up until reset'
      : timeLeft
        ? `Runs out in ${timeLeft} at recent usage`
        : meter.projection
          ? 'Lasts until reset at recent usage'
          : null;
  const indicator = outlook && (
    <span
      role="img"
      aria-label={outlook}
      title={outlook}
      className={clsx(
        'inline-flex shrink-0 items-center gap-0.5 text-[10px] tabular-nums',
        lasts ? 'text-success' : 'text-warning'
      )}
    >
      {lasts ? <Check size={11} aria-hidden /> : <X size={11} aria-hidden />}
      {timeLeft}
    </span>
  );
  const projectedPct = meter.projection ? Math.min(100, meter.projection.percentAtReset) : null;
  const bar = pct !== null && (
    <div
      className="bg-bg-subtle border-border/30 relative h-1.5 overflow-hidden rounded-full border"
      title={
        meter.projection
          ? showRemaining
            ? `About ${Math.max(0, Math.round(100 - meter.projection.percentAtReset))}% left at reset at recent usage`
            : `About ${Math.round(meter.projection.percentAtReset)}% at reset at recent usage`
          : undefined
      }
    >
      {!showRemaining && projectedPct !== null && projectedPct > pct && (
        <div
          data-testid="meter-projection"
          className={clsx(
            'absolute inset-y-0 left-0 opacity-35',
            timeLeft ? 'bg-warning' : statusColor(meter.status)
          )}
          style={{ width: `${projectedPct}%` }}
        />
      )}
      <div
        className={clsx(
          'relative h-full rounded-full transition-all duration-500',
          statusColor(meter.status)
        )}
        style={{ width: `${shownPct}%` }}
      />
    </div>
  );

  const remaining =
    meter.remaining !== undefined
      ? formatMeterValue(meter.remaining, meter.unit, true, { currency, rate, symbol })
      : undefined;

  if (compact) {
    return (
      <div className="flex flex-col gap-0.5">
        <div className="flex min-w-0 items-center justify-between gap-1">
          <span className="text-text-secondary flex-1 truncate text-[11px]">{meter.label}</span>
          {(pct !== null || reset) && (
            <span
              className="text-text-muted flex-shrink-0 text-[10px] tabular-nums"
              title={reset ? `Resets at ${reset.absolute}` : undefined}
            >
              {shownPct !== null && `${Math.round(shownPct)}%${showRemaining ? ' left' : ''}`}
              {pct !== null && reset && ' · '}
              {reset?.short}
            </span>
          )}
          {indicator}
        </div>
        {bar}
      </div>
    );
  }

  return (
    <div
      className={clsx(
        'flex flex-col gap-1 py-0.5',
        onClick && 'hover:bg-bg-hover -mx-1 cursor-pointer rounded px-1 transition-colors'
      )}
      onClick={onClick}
      title={onClick ? 'Click to view history' : undefined}
    >
      <div className="flex min-w-0 items-center justify-between gap-1">
        <span className="text-text-secondary min-w-0 flex-1 truncate text-xs">{meter.label}</span>
        {meter.scope && (
          <span className="text-text-muted bg-bg-subtle border-border-glass/40 shrink-0 rounded border px-1 font-mono text-[10px] tracking-wider uppercase">
            {meter.scope}
          </span>
        )}
      </div>
      {bar}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        {indicator}
        {remaining !== undefined && (
          <span className="text-text text-xs tabular-nums">{remaining} left</span>
        )}
        {period && <span className="text-text-muted text-[10px]">{period}</span>}
        {shownPct !== null && (
          <span
            className={clsx(
              'text-xs font-semibold tabular-nums',
              meter.status === 'exhausted' || meter.status === 'critical'
                ? 'text-danger'
                : meter.status === 'warning'
                  ? 'text-warning'
                  : 'text-text-secondary'
            )}
          >
            {Math.round(shownPct)}%{showRemaining && ' left'}
          </span>
        )}
        {reset && (
          <span
            className={clsx(
              'text-[10px] tabular-nums',
              meter.status === 'exhausted' || meter.status === 'critical'
                ? 'text-text font-medium'
                : 'text-text-muted'
            )}
            title={`Resets at ${reset.absolute}`}
          >
            {reset.long}
          </span>
        )}
      </div>
    </div>
  );
};
