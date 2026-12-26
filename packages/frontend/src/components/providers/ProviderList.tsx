import { Edit2, Trash2 } from 'lucide-react';

import { AnthropicLoginAlert } from '../../contexts/AnthropicAlerts';
import type { Provider } from '../../lib/api';
import { ActionMenu } from '../ui/ActionMenu';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';

interface Props {
  providers: Provider[];
  getQuotaDisplay: (provider: Provider) => React.ReactNode;
  onEdit: (provider: Provider) => void;
  onToggleEnabled: (provider: Provider, newState: boolean) => void;
  onDelete: (provider: Provider) => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const countModels = (p: Provider): number => {
  if (!p.models) return 0;
  if (Array.isArray(p.models)) return p.models.length;
  if (typeof p.models === 'object') return Object.keys(p.models).length;
  return 0;
};

export function ProviderList({
  providers,
  getQuotaDisplay,
  onEdit,
  onToggleEnabled,
  onDelete,
}: Props) {
  return (
    <>
      {/* Mobile rows */}
      <div className="px-3 md:hidden">
        {providers.length === 0 ? (
          <div className="text-text-secondary py-6 text-center text-sm">
            No providers configured
          </div>
        ) : (
          providers.map((p) => {
            const enabled = p.enabled !== false;
            const quota = getQuotaDisplay(p);
            return (
              <article key={p.id} className="border-border-glass border-b last:border-b-0">
                <div className="flex items-start gap-1">
                  <button
                    type="button"
                    onClick={() => onEdit(p)}
                    className="flex min-h-11 min-w-0 flex-1 flex-col gap-1 py-3 text-left"
                  >
                    <span
                      className={`font-heading text-sm font-semibold break-all ${enabled ? 'text-text' : 'text-text-muted'}`}
                    >
                      {p.id}
                    </span>
                    {p.oauthProvider === 'anthropic' && (
                      <AnthropicLoginAlert accountId={p.oauthAccount || p.id} />
                    )}
                    {p.name && p.name !== p.id && (
                      <span className="text-text-secondary truncate text-xs">{p.name}</span>
                    )}
                    <span className="text-text-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span>{plural(countModels(p), 'model')}</span>
                    </span>
                  </button>
                  <div className="flex items-center gap-1 pt-3">
                    <Switch
                      checked={enabled}
                      aria-label={`Enable ${p.id}`}
                      onChange={(val) => onToggleEnabled(p, val)}
                      size="sm"
                    />
                    <ActionMenu
                      label={`Actions for ${p.id}`}
                      items={[
                        { label: 'Edit', onSelect: () => onEdit(p) },
                        { label: 'Delete', onSelect: () => onDelete(p), danger: true },
                      ]}
                      className="-mt-1.5"
                    />
                  </div>
                </div>
                {quota ? <div className="-mt-1 flex items-center pb-3">{quota}</div> : null}
              </article>
            );
          })
        )}
      </div>

      {/* Desktop table */}
      <div className="hidden overflow-x-auto md:block">
        <table className="font-body w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th
                className="border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase"
                style={{ paddingLeft: '24px' }}
              >
                ID / Name
              </th>
              <th className="border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase">
                Status
              </th>
              <th className="border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase">
                Models
              </th>
              <th className="border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase">
                Quota/Balance
              </th>
              <th
                className="border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase"
                style={{ paddingRight: '24px', textAlign: 'right' }}
              >
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {providers.map((p) => (
              <tr
                key={p.id}
                onClick={() => onEdit(p)}
                style={{ cursor: 'pointer' }}
                className="hover:bg-bg-hover"
              >
                <td
                  className="border-border-glass text-text border-b px-4 py-3 text-left"
                  style={{ paddingLeft: '24px' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Edit2 size={12} style={{ opacity: 0.5 }} />
                    <div style={{ fontWeight: 600 }}>{p.id}</div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                      ( {p.name} )
                    </div>
                  </div>
                  {p.oauthProvider === 'anthropic' && (
                    <AnthropicLoginAlert accountId={p.oauthAccount || p.id} />
                  )}
                </td>
                <td className="border-border-glass text-text border-b px-4 py-3 text-left">
                  <div onClick={(e) => e.stopPropagation()}>
                    <Switch
                      checked={p.enabled !== false}
                      onChange={(val) => onToggleEnabled(p, val)}
                      size="sm"
                    />
                  </div>
                </td>
                <td className="border-border-glass text-text border-b px-4 py-3 text-left">
                  {countModels(p)}
                </td>
                <td className="border-border-glass text-text border-b px-4 py-3 text-left">
                  {getQuotaDisplay(p)}
                </td>
                <td
                  className="border-border-glass text-text border-b px-4 py-3 text-left"
                  style={{ paddingRight: '24px', textAlign: 'right' }}
                >
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(p);
                      }}
                      style={{ color: 'var(--color-danger)' }}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
