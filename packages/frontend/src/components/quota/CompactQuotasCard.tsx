import { clsx } from 'clsx';
import { AlertTriangle, Plus } from 'lucide-react';
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { AnthropicLoginAlert } from '../../contexts/AnthropicAlerts';
import { useSidebar } from '../../contexts/SidebarContext';
import type { Meter, QuotaCheckerInfo } from '../../types/quota';
import { AllowanceMeterRow } from './AllowanceMeterRow';
import {
  getCheckerDisplayName,
  isSameName,
  sortQuotaCheckersByDisplayName,
} from './checker-presentation';
import type { SubscriptionPool } from './pool-types';
import { PoolSummary } from './PoolSummary';
import { getStaleReadingMessage } from './StaleReadingNotice';
import { SubscriptionPoolEditor } from './SubscriptionPoolEditor';

interface CompactQuotasCardProps {
  allowanceQuotas: QuotaCheckerInfo[];
  /** Every configured checker, including pending ones; used to tell which pool members exist. */
  configuredQuotas: QuotaCheckerInfo[];
  displayNameMap?: Map<string, string>;
}

function getAllowanceMeters(meters: Meter[]): Meter[] {
  return meters.filter((m) => m.kind === 'allowance');
}

export const CompactQuotasCard: React.FC<CompactQuotasCardProps> = ({
  allowanceQuotas,
  configuredQuotas,
  displayNameMap,
}) => {
  const { pools, savePools } = useSidebar();
  const [editing, setEditing] = useState<SubscriptionPool | 'new' | null>(null);
  const grouped = new Set(pools.flatMap((pool) => pool.members.map((member) => member.checkerId)));
  const singles = allowanceQuotas.filter((q) => !grouped.has(q.checkerId));
  const canCreate = singles.filter((q) => getAllowanceMeters(q.meters).length > 0).length >= 2;

  return (
    <>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-text-muted text-[10px] font-medium tracking-wider uppercase">
          Quotas
        </span>
        {canCreate && (
          <button
            type="button"
            className="text-text-muted hover:text-text flex items-center gap-0.5 text-[11px]"
            onClick={() => setEditing('new')}
          >
            <Plus size={12} /> New pool
          </button>
        )}
      </div>
      {pools.map((pool) => {
        const accounts = pool.members.flatMap(
          (member) => allowanceQuotas.find((q) => q.checkerId === member.checkerId) ?? []
        );
        return (
          <PoolSummary
            key={pool.id}
            pool={pool}
            accounts={accounts}
            onEdit={() => setEditing(pool)}
            onToggle={() =>
              savePools((current) =>
                current.map((p) => (p.id === pool.id ? { ...p, expanded: !pool.expanded } : p))
              )
            }
          >
            <AccountRows allowanceQuotas={accounts} displayNameMap={displayNameMap} showRemaining />
          </PoolSummary>
        );
      })}
      <AccountRows
        allowanceQuotas={sortQuotaCheckersByDisplayName(singles, displayNameMap)}
        displayNameMap={displayNameMap}
      />
      {editing && (
        <SubscriptionPoolEditor
          pool={editing === 'new' ? undefined : editing}
          pools={pools}
          quotas={configuredQuotas}
          displayNameMap={displayNameMap}
          onClose={() => setEditing(null)}
          onSave={(next) => {
            savePools((current) =>
              editing === 'new'
                ? [...current, next]
                : current.map((p) => (p.id === next.id ? { ...next, expanded: p.expanded } : p))
            );
            setEditing(null);
          }}
          onDelete={(id) => {
            savePools((current) => current.filter((p) => p.id !== id));
            setEditing(null);
          }}
        />
      )}
    </>
  );
};

function AccountRows({
  allowanceQuotas: sortedQuotas,
  displayNameMap,
  showRemaining,
}: Pick<CompactQuotasCardProps, 'allowanceQuotas' | 'displayNameMap'> & {
  showRemaining?: boolean;
}) {
  const navigate = useNavigate();
  if (!sortedQuotas.length) return null;

  return (
    <div
      className="hover:bg-bg-hover cursor-pointer space-y-1 px-2 py-1 transition-colors"
      onClick={() => navigate('/quotas')}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void navigate('/quotas');
        }
      }}
    >
      {sortedQuotas.map((quota, idx) => {
        const displayName = getCheckerDisplayName(
          quota.checkerType,
          quota.checkerId,
          displayNameMap
        );
        const allowanceMeters = getAllowanceMeters(quota.meters);
        const isLast = idx === sortedQuotas.length - 1;
        const providerName = quota.provider || quota.checkerId;
        const showProviderName = !isSameName(providerName, displayName);
        const heading = (
          <div className="min-w-0 flex-1 text-[11px]">
            <div className="text-text-muted truncate">{displayName}</div>
            {showProviderName && (
              <div className="text-text-secondary break-words" title={providerName}>
                {providerName}
              </div>
            )}
            {quota.oauthProvider === 'anthropic' && (
              <AnthropicLoginAlert accountId={quota.oauthAccountId || providerName} />
            )}
          </div>
        );

        if (!quota.success) {
          return (
            <div
              key={quota.checkerId}
              className={clsx(
                'flex min-w-0 items-center gap-2 py-1',
                !isLast && 'border-border border-b pb-1.5'
              )}
            >
              {heading}
              <AlertTriangle className="text-danger h-3 w-3 flex-shrink-0" />
            </div>
          );
        }

        if (allowanceMeters.length === 0) {
          return (
            <div
              key={quota.checkerId}
              className={clsx(
                'flex min-w-0 items-center gap-2 py-1',
                !isLast && 'border-border border-b pb-1.5'
              )}
            >
              {heading}
              <span className="text-text-muted text-[11px]">—</span>
            </div>
          );
        }

        // Show the service and provider once, then stack their allowance meters below.
        return (
          <div
            key={quota.checkerId}
            className={clsx('min-w-0 py-1', !isLast && 'border-border border-b pb-1.5')}
          >
            <div className="mb-0.5 flex min-w-0 items-center gap-1">
              {heading}
              {quota.stale && (
                <span
                  className="flex-shrink-0"
                  role="img"
                  title={getStaleReadingMessage(quota.error)}
                  aria-label={getStaleReadingMessage(quota.error)}
                >
                  <AlertTriangle className="text-warning h-3 w-3" aria-hidden="true" />
                </span>
              )}
            </div>
            <div className="space-y-px">
              {allowanceMeters.map((meter) => (
                <AllowanceMeterRow
                  key={meter.key}
                  meter={meter}
                  compact
                  showRemaining={showRemaining}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
