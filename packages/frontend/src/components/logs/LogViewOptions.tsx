import { SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';

import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { Select } from '../ui/Select';
import {
  COST_ROUND_UP_DECIMALS,
  LOG_VIEW_GROUPS,
  type LogViewId,
  MOBILE_LOG_ITEMS,
  parseCostDecimals,
} from './viewPrefs';

interface LogViewOptionsProps {
  hidden: ReadonlySet<LogViewId>;
  onChange: (id: LogViewId, visible: boolean) => void;
  onReset: () => void;
  isDefault: boolean;
  mobile: boolean;
  costDecimals: number | null;
  onCostDecimalsChange: (decimals: number | null) => void;
}

export const LogViewOptions = ({
  hidden,
  onChange,
  onReset,
  isDefault,
  mobile,
  costDecimals,
  onCostDecimalsChange,
}: LogViewOptionsProps) => {
  const [isOpen, setIsOpen] = useState(false);
  const close = () => setIsOpen(false);

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        leftIcon={<SlidersHorizontal size={14} />}
        onClick={() => setIsOpen(true)}
      >
        View
      </Button>
      <Modal
        isOpen={isOpen}
        onClose={close}
        title="View options"
        footer={
          <>
            <Button variant="ghost" onClick={onReset} disabled={isDefault}>
              Reset to defaults
            </Button>
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
          </>
        }
      >
        <div className="mb-4">
          <Select
            label="Cost rounding"
            value={String(costDecimals)}
            onChange={(value) => onCostDecimalsChange(parseCostDecimals(value))}
            options={[
              { value: 'null', label: 'Exact' },
              ...COST_ROUND_UP_DECIMALS.map((decimals) => ({
                value: String(decimals),
                label: `Round up to ${decimals} decimals`,
              })),
            ]}
          />
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {LOG_VIEW_GROUPS.map((group) => {
            const items = mobile
              ? group.items.filter((item) => MOBILE_LOG_ITEMS.has(item.id))
              : group.items;
            if (mobile && items.length === 0) return null;
            const columnId = 'locked' in group || 'headingOnly' in group ? null : group.id;
            const columnHidden = columnId !== null && hidden.has(columnId);

            return (
              <fieldset key={group.id} className="text-text m-0 min-w-0 border-0 p-0 text-sm">
                {'headingOnly' in group ? (
                  <div className="py-1 font-semibold">{group.label}</div>
                ) : (
                  <label className="flex items-center gap-2 py-1 font-semibold">
                    <input
                      type="checkbox"
                      checked={!columnHidden}
                      disabled={columnId === null}
                      onChange={(e) => columnId && onChange(columnId, e.target.checked)}
                    />
                    {group.label}
                  </label>
                )}
                {items.map((item) => (
                  <label
                    key={item.id}
                    className="text-text-secondary flex items-center gap-2 py-1 pl-5 has-disabled:opacity-50"
                  >
                    <input
                      type="checkbox"
                      checked={!hidden.has(item.id)}
                      disabled={columnHidden}
                      onChange={(e) => onChange(item.id, e.target.checked)}
                    />
                    {item.label}
                  </label>
                ))}
              </fieldset>
            );
          })}
        </div>
      </Modal>
    </>
  );
};
