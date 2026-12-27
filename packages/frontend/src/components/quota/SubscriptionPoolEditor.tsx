import React, { useState } from 'react';

import type { QuotaCheckerInfo } from '../../types/quota';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';
import {
  getCheckerDisplayName,
  isSameName,
  sortQuotaCheckersByDisplayName,
} from './checker-presentation';
import type { SubscriptionPool } from './pool-types';

interface SubscriptionPoolEditorProps {
  /** Pool being edited; omit to create a new one. */
  pool?: SubscriptionPool;
  pools: SubscriptionPool[];
  /** Every configured checker; a selected member absent from this list is shown as missing. */
  quotas: QuotaCheckerInfo[];
  displayNameMap?: Map<string, string>;
  onSave: (pool: SubscriptionPool) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

export const SubscriptionPoolEditor: React.FC<SubscriptionPoolEditorProps> = ({
  pool,
  pools,
  quotas,
  displayNameMap,
  onSave,
  onDelete,
  onClose,
}) => {
  const [name, setName] = useState(pool?.name ?? '');
  // checkerId -> raw weight input; presence in the map means selected.
  const [weights, setWeights] = useState(
    () => new Map(pool?.members.map((m) => [m.checkerId, String(m.weight)]))
  );

  const quotasById = new Map(quotas.map((q) => [q.checkerId, q]));
  const otherPoolByMember = new Map(
    pools
      .filter((p) => p.id !== pool?.id)
      .flatMap((p) => p.members.map((m) => [m.checkerId, p.name] as const))
  );

  // Selected members stay listed even if they currently report no allowance meters.
  const candidates = sortQuotaCheckersByDisplayName(
    quotas.filter(
      (q) =>
        q.meters.some((m) => m.kind === 'allowance') ||
        pool?.members.some((m) => m.checkerId === q.checkerId)
    ),
    displayNameMap
  );
  const missingIds = [...weights.keys()].filter((id) => !quotasById.has(id));

  const invalidWeightIds = new Set(
    [...weights]
      .filter(([, value]) => !(Number(value) > 0 && Number.isFinite(Number(value))))
      .map(([checkerId]) => checkerId)
  );
  // Another tab may have claimed a selected member since this editor opened.
  const canSave =
    name.trim() !== '' &&
    weights.size >= 2 &&
    invalidWeightIds.size === 0 &&
    ![...weights.keys()].some((id) => otherPoolByMember.has(id));

  const setSelected = (checkerId: string, selected: boolean) => {
    setWeights((current) => {
      const next = new Map(current);
      if (selected) next.set(checkerId, '1');
      else next.delete(checkerId);
      return next;
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    onSave({
      // Not crypto.randomUUID(): it's unavailable over plain HTTP.
      id: pool?.id ?? `pool-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: name.trim(),
      expanded: pool?.expanded ?? false,
      members: [...weights].map(([checkerId, weight]) => ({ checkerId, weight: Number(weight) })),
    });
  };

  const formId = React.useId();

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={pool ? 'Edit pool' : 'New pool'}
      fullScreenOnMobile
      footer={
        <>
          {pool && (
            <Button variant="danger" className="mr-auto" onClick={() => onDelete(pool.id)}>
              Delete pool
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            Save
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-4">
        <p className="text-text-muted text-xs">
          Pools change only this browser's sidebar, not routing. When limits aren't available,
          weights set relative capacity. Use 1 and 4 if one plan has four times the capacity.
        </p>

        <Input label="Name" value={name} onChange={(e) => setName(e.target.value)} />

        <fieldset className="flex flex-col gap-2">
          <legend className="text-text-secondary mb-2 text-xs font-medium">
            Subscriptions (pick at least 2)
          </legend>

          {candidates.length === 0 && missingIds.length === 0 && (
            <p className="text-text-muted text-xs">No allowance subscriptions available.</p>
          )}

          {candidates.map((quota) => {
            const { checkerId } = quota;
            const label = getCheckerDisplayName(quota.checkerType, checkerId, displayNameMap);
            const weight = weights.get(checkerId);
            const selected = weight !== undefined;
            const otherPool = otherPoolByMember.get(checkerId);
            return (
              <div key={checkerId} className="flex min-h-[27px] items-center gap-3">
                <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0"
                    checked={selected}
                    disabled={!selected && otherPool !== undefined}
                    onChange={(e) => setSelected(checkerId, e.target.checked)}
                  />
                  <span className="text-text min-w-0 break-words">
                    {label}
                    {!isSameName(label, quota.provider || checkerId) && (
                      <span className="text-text-muted ml-2 text-xs">
                        {quota.provider || checkerId}
                      </span>
                    )}
                    {otherPool !== undefined && (
                      <span className="text-text-muted ml-2 text-xs">(in {otherPool})</span>
                    )}
                  </span>
                </label>
                {selected && (
                  <div className="w-20 shrink-0">
                    <Input
                      type="number"
                      min="0"
                      step="any"
                      aria-label={`Weight for ${label} (${checkerId})`}
                      value={weight}
                      error={invalidWeightIds.has(checkerId) ? 'Must be > 0' : undefined}
                      onChange={(e) =>
                        setWeights((current) => new Map(current).set(checkerId, e.target.value))
                      }
                    />
                  </div>
                )}
              </div>
            );
          })}

          {missingIds.map((checkerId) => (
            <div key={checkerId} className="flex items-center gap-3">
              <span className="text-text min-w-0 flex-1 text-sm break-words">
                {checkerId}
                <span className="text-warning ml-2 text-xs">Missing</span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Remove ${checkerId}`}
                onClick={() => setSelected(checkerId, false)}
              >
                Remove
              </Button>
            </div>
          ))}
        </fieldset>
      </form>
    </Modal>
  );
};
