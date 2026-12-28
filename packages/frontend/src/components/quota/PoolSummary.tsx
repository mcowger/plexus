import { clsx } from 'clsx';
import { Check, ChevronDown, Pencil, Users, X } from 'lucide-react';
import React from 'react';

import { AnthropicLoginAlert } from '../../contexts/AnthropicAlerts';
import { useNow } from '../../hooks/useNow';
import { formatResetCountdown, type ResetCountdown } from '../../lib/format';
import type { QuotaCheckerInfo } from '../../types/quota';
import { statusColor } from './AllowanceMeterRow';
import type { SubscriptionPool } from './pool-types';
import { calculatePool } from './quota-pool';

const percent = (value: number) => `${Math.round(value * 10) / 10}%`;
function remainingStatus(available: number) {
  if (available <= 10) return 'critical';
  return available <= 25 ? 'warning' : 'ok';
}

function runoutLabel(time: ResetCountdown) {
  if (time.remainingMs <= 0) return 'Projected to be empty now';
  return time.long.startsWith('resets in ')
    ? `Runs out in ${time.short}`
    : `Runs out on ${time.short}`;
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
      {windows.map(({ key, label, available, segments, outlook }) => {
        const partial = segments.some((s) => s.percent === null);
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
              <span className="text-text-muted flex shrink-0 items-center gap-1">
                {available === null ? 'Unknown' : `${partial ? '≥' : ''}${percent(available)} left`}
                {outlook !== 'unknown' && (
                  <span
                    role="img"
                    title={pace}
                    aria-label={pace}
                    className={clsx(
                      'inline-flex items-center gap-0.5 self-center',
                      lasts ? 'text-success' : 'text-warning'
                    )}
                  >
                    {lasts ? <Check size={12} aria-hidden /> : <X size={12} aria-hidden />}
                    {timeLeft?.short ?? (outlook === 'exhausted' ? 'Empty' : '')}
                  </span>
                )}
              </span>
            </div>
            <div className="bg-bg-subtle border-border/30 h-1.5 overflow-hidden rounded-full border">
              {available !== null && (
                <div
                  className={clsx('h-full rounded-full', statusColor(remainingStatus(available)))}
                  style={{ width: `${available}%` }}
                />
              )}
            </div>
            {partial && <div className="text-warning">Incomplete readings</div>}
          </div>
        );
      })}
      {pool.expanded && exhausted > 0 && (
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
