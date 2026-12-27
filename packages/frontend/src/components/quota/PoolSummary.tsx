import { clsx } from 'clsx';
import { Check, ChevronDown, Pencil, Users, X } from 'lucide-react';
import React from 'react';

import { AnthropicLoginAlert } from '../../contexts/AnthropicAlerts';
import { useNow } from '../../hooks/useNow';
import { formatResetCountdown, type ResetCountdown } from '../../lib/format';
import type { QuotaCheckerInfo } from '../../types/quota';
import { statusColor } from './AllowanceMeterRow';
import type { SubscriptionPool } from './pool-types';
import { calculatePool, type PoolWindow } from './quota-pool';

const percent = (value: number) => `${Math.round(value * 10) / 10}%`;
const hatch = {
  backgroundImage: 'repeating-linear-gradient(120deg, transparent 0 3px, currentColor 3px 4px)',
};

function runoutLabel(time: ResetCountdown) {
  if (time.remainingMs <= 0) return 'Projected to be empty now';
  return time.long.startsWith('resets in ')
    ? `Runs out in ${time.short}`
    : `Runs out on ${time.short}`;
}

function segmentDetail(segment: PoolWindow['segments'][number], now: number) {
  const { meter, blocked, percent: used } = segment;
  if (!meter || used === null) return 'Reading unavailable';
  const reset = formatResetCountdown(meter.resetsAt, now);
  const full = formatResetCountdown(meter.projection?.fullAt, now);
  return [
    `${percent(used)} used`,
    blocked && 'Blocked by a limit',
    reset && reset.long,
    meter.projection && `Projected ${percent(meter.projection.percentAtReset)} at reset`,
    full && runoutLabel(full),
  ]
    .filter(Boolean)
    .join(' · ');
}

interface PoolSummaryProps {
  pool: SubscriptionPool;
  accounts: QuotaCheckerInfo[];
  onEdit: () => void;
  onToggle: () => void;
  children: React.ReactNode;
}

export function PoolSummary({ pool, accounts, onEdit, onToggle, children }: PoolSummaryProps) {
  const now = useNow(30_000);
  const { exhausted, unavailable, windows } = calculatePool(pool, accounts, now);
  const count = pool.members.length;
  return (
    <section className="border-border text-text-secondary border-b py-1 text-[11px] tabular-nums">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={pool.expanded}
          onClick={onToggle}
          className="hover:text-text flex min-w-0 flex-1 items-center gap-1 py-1 text-left"
        >
          <ChevronDown size={12} className={clsx('shrink-0', !pool.expanded && '-rotate-90')} />
          <span className="min-w-0 flex-1 font-medium break-words">{pool.name}</span>
          <span className="text-text-muted flex shrink-0 items-center gap-1">
            <Users size={12} aria-hidden />
            {count}
            <span className="sr-only"> accounts</span>
          </span>
        </button>
        <button
          type="button"
          aria-label={`Edit ${pool.name} pool`}
          onClick={onEdit}
          className="text-text-muted hover:text-text p-1"
        >
          <Pencil size={12} />
        </button>
      </div>
      {windows.map(({ key, label, used, segments, refills, outlook }) => {
        const partial = segments.some((s) => s.percent === null);
        const next = refills[0];
        const lasts = outlook === 'lasts';
        const timeLeft =
          typeof outlook === 'object'
            ? formatResetCountdown(new Date(outlook.fullAt).toISOString(), now)
            : null;
        const pace = lasts
          ? 'Lasts until next refill at current pace'
          : timeLeft
            ? `${runoutLabel(timeLeft)} at current pace`
            : 'No usable capacity until refill';
        return (
          <div key={key} className="mb-1">
            <div className="flex items-baseline justify-between gap-1">
              <span className="min-w-0 break-words">{label}</span>
              <span className="text-text-muted shrink-0">
                {used === null ? 'Unknown' : `${partial ? '≥' : ''}${percent(used)} used`}
              </span>
            </div>
            <div className="relative flex gap-0.5">
              {segments.map((segment) => {
                const { checkerId, share, meter, blocked, percent: value } = segment;
                const name = accounts.find((a) => a.checkerId === checkerId)?.provider || checkerId;
                const detail = `${name} · ${label} · ${segmentDetail(segment, now)}`;
                return (
                  <button
                    key={checkerId}
                    type="button"
                    aria-label={detail}
                    style={{ flex: `${share} 1 0%` }}
                    className="group/segment min-w-0 py-1 first:rounded-l-full last:rounded-r-full"
                    onClick={(e) => e.currentTarget.focus()}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        e.currentTarget.blur();
                      }
                    }}
                  >
                    <span
                      className="bg-bg-subtle border-border text-text-muted block h-2 overflow-hidden rounded-[inherit] border"
                      style={blocked || value === null ? hatch : undefined}
                    >
                      {meter && value !== null && (
                        <span
                          className={clsx('block h-full', statusColor(meter.status))}
                          style={{ width: `${value}%` }}
                        />
                      )}
                    </span>
                    <span className="bg-bg-surface border-border text-text pointer-events-none absolute inset-x-0 top-full z-10 hidden rounded border p-2 text-left break-words shadow-sm group-hover/segment:block group-focus/segment:block">
                      {detail}
                    </span>
                  </button>
                );
              })}
            </div>
            {partial && <div className="text-warning">Incomplete readings</div>}
            <div className="text-text-muted flex flex-wrap items-center justify-between gap-x-1">
              {next && (
                <span>
                  Refill{' '}
                  {formatResetCountdown(new Date(next.at).toISOString(), now)?.long.replace(
                    /^resets /,
                    ''
                  )}
                </span>
              )}
              {outlook !== 'unknown' && (
                <span
                  role="img"
                  title={pace}
                  aria-label={pace}
                  className={clsx(
                    'inline-flex items-center gap-0.5',
                    lasts ? 'text-success' : 'text-warning'
                  )}
                >
                  {lasts ? <Check size={12} aria-hidden /> : <X size={12} aria-hidden />}
                  {timeLeft?.short ?? (outlook === 'exhausted' ? 'Empty' : '')}
                </span>
              )}
            </div>
            {pool.expanded && (
              <div className="text-text-muted">
                {outlook === 'unknown' ? 'Pace unavailable' : pace}
              </div>
            )}
            {pool.expanded &&
              refills.map((refill) => (
                <div
                  key={refill.at}
                  className="text-text-muted flex flex-wrap justify-between gap-x-1"
                >
                  <span>{formatResetCountdown(new Date(refill.at).toISOString(), now)?.short}</span>
                  <span>{percent(refill.available)} usable</span>
                </div>
              ))}
          </div>
        );
      })}
      {pool.expanded && windows.some((w) => w.refills.length) && (
        <div className="text-text-muted text-[10px]">
          Refill amounts assume full resets and no further use.
        </div>
      )}
      {exhausted > 0 && (
        <div className="text-warning">
          {exhausted} of {count} exhausted
        </div>
      )}
      {unavailable > 0 && (
        <div className="text-warning">
          {unavailable} of {count} unavailable
        </div>
      )}
      {!pool.expanded &&
        accounts.map(
          (a) =>
            a.oauthProvider === 'anthropic' && (
              <AnthropicLoginAlert
                key={a.checkerId}
                accountId={a.oauthAccountId || a.provider || a.checkerId}
                label={a.provider || a.checkerId}
              />
            )
        )}
      {pool.expanded && <div className="border-border mt-1 border-t">{children}</div>}
    </section>
  );
}
