import { Plus, Trash2, X } from 'lucide-react';

import { Button } from '../../ui/Button';
import { OpenRouterSlugInput } from '../../ui/OpenRouterSlugInput';
import { FIELD_CLS } from './constants';
import type { ModelConfig } from './types';

interface Props {
  modelId: string;
  modelConfig: ModelConfig;
  updateModelConfig: (modelId: string, updates: any) => void;
}

const audioOptionValue = (audio: boolean | undefined) => {
  if (audio === undefined) return 'any';
  if (audio) return 'yes';
  return 'no';
};

const audioFromOption = (value: string) => {
  if (value === 'any') return undefined;
  return value === 'yes';
};

interface PerSecondRate {
  resolution?: string;
  audio?: boolean;
  amount: number;
}

export function ModelPricing({ modelId, modelConfig, updateModelConfig }: Props) {
  const mCfg = modelConfig;
  const rates: PerSecondRate[] = mCfg.pricing?.rates ?? [];
  const setRates = (next: PerSecondRate[]) =>
    updateModelConfig(modelId, { pricing: { ...mCfg.pricing, rates: next } });
  const updateRate = (index: number, patch: Partial<PerSecondRate>) =>
    setRates(rates.map((rate, i) => (i === index ? { ...rate, ...patch } : rate)));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div className="flex flex-col gap-1">
        <label className="font-body text-text-secondary text-[11px] font-medium">
          Pricing Source
        </label>
        <select
          className={FIELD_CLS}
          value={mCfg.pricing?.source || 'simple'}
          onChange={(e) => {
            const newSource = e.target.value;
            let newPricing: any;
            if (newSource === 'simple')
              newPricing = {
                source: 'simple',
                input: mCfg.pricing?.input || 0,
                output: mCfg.pricing?.output || 0,
                cached: mCfg.pricing?.cached || 0,
                cache_write: mCfg.pricing?.cache_write || 0,
              };
            else if (newSource === 'openrouter')
              newPricing = {
                source: 'openrouter',
                slug: mCfg.pricing?.slug || '',
                ...(mCfg.pricing?.discount !== undefined && {
                  discount: mCfg.pricing.discount,
                }),
              };
            else if (newSource === 'defined')
              newPricing = {
                source: 'defined',
                range: mCfg.pricing?.range || [],
              };
            else if (newSource === 'per_request')
              newPricing = {
                source: 'per_request',
                amount: mCfg.pricing?.amount || 0,
              };
            else if (newSource === 'per_second')
              newPricing = {
                source: 'per_second',
                amount: mCfg.pricing?.source === 'per_second' ? mCfg.pricing.amount || 0 : 0,
                rates: mCfg.pricing?.rates || [],
              };
            updateModelConfig(modelId, { pricing: newPricing });
          }}
        >
          <option value="simple">Simple</option>
          <option value="openrouter">OpenRouter</option>
          <option value="defined">Ranges (Complex)</option>
          <option value="per_request">Per Request (Flat Fee)</option>
          <option value="per_second">Per Second (Video)</option>
        </select>
      </div>

      {mCfg.pricing?.source === 'simple' && (
        <div className="grid grid-cols-2 gap-1.5">
          {[
            { label: 'Input $/M', key: 'input' },
            { label: 'Output $/M', key: 'output' },
            { label: 'Cached $/M', key: 'cached' },
            { label: 'Cache Write $/M', key: 'cache_write' },
          ].map(({ label, key }) => (
            <div key={key} className="flex flex-col gap-0.5">
              <label className="font-body text-text-secondary text-[11px] font-medium">
                {label}
              </label>
              <input
                className={FIELD_CLS}
                type="number"
                step="0.000001"
                value={(mCfg.pricing as any)[key] || 0}
                onChange={(e) =>
                  updateModelConfig(modelId, {
                    pricing: {
                      ...mCfg.pricing,
                      [key]: parseFloat(e.target.value),
                    },
                  })
                }
              />
            </div>
          ))}
        </div>
      )}

      {mCfg.pricing?.source === 'openrouter' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-0.5">
            <label className="font-body text-text-secondary text-[11px] font-medium">
              OpenRouter Model Slug
            </label>
            <OpenRouterSlugInput
              placeholder="e.g. anthropic/claude-3.5-sonnet"
              value={mCfg.pricing.slug || ''}
              onChange={(value) =>
                updateModelConfig(modelId, {
                  pricing: { ...mCfg.pricing, slug: value },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-0.5">
            <label className="font-body text-text-secondary text-[11px] font-medium">
              Discount <span className="text-text-muted font-normal">(0.1 = 10% off)</span>
            </label>
            <input
              className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-full rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
              type="number"
              step="0.01"
              min="0"
              max="1"
              value={mCfg.pricing.discount ?? ''}
              onChange={(e) => {
                const val = e.target.value;
                if (val === '') {
                  const { discount, ...rest } = mCfg.pricing;
                  updateModelConfig(modelId, { pricing: rest });
                } else
                  updateModelConfig(modelId, {
                    pricing: { ...mCfg.pricing, discount: parseFloat(val) },
                  });
              }}
            />
          </div>
        </div>
      )}

      {mCfg.pricing?.source === 'defined' && (
        <div className="flex flex-col gap-2">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="font-body text-text-secondary text-[11px] font-medium">
              Pricing Ranges
            </span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const currentRanges = mCfg.pricing.range || [];
                updateModelConfig(modelId, {
                  pricing: {
                    ...mCfg.pricing,
                    range: [
                      ...currentRanges,
                      {
                        lower_bound: 0,
                        upper_bound: 0,
                        input_per_m: 0,
                        output_per_m: 0,
                        cache_write_per_m: 0,
                      },
                    ],
                  },
                });
              }}
              leftIcon={<Plus size={14} />}
            >
              Add Range
            </Button>
          </div>
          {(mCfg.pricing.range || []).map((range: any, idx: number) => (
            <div
              key={idx}
              className="border-border-glass relative flex flex-col gap-1.5 border-b pb-2"
            >
              <Button
                size="sm"
                variant="ghost"
                style={{
                  position: 'absolute',
                  top: '6px',
                  right: '6px',
                  color: 'var(--color-danger)',
                  padding: '4px',
                }}
                onClick={() => {
                  const r = [...mCfg.pricing.range];
                  r.splice(idx, 1);
                  updateModelConfig(modelId, {
                    pricing: { ...mCfg.pricing, range: r },
                  });
                }}
              >
                <X size={14} />
              </Button>
              <div className="grid grid-cols-2" style={{ gap: '6px' }}>
                {[
                  {
                    label: 'Lower Bound',
                    field: 'lower_bound',
                    val: range.lower_bound,
                  },
                  {
                    label: 'Upper Bound (0=∞)',
                    field: 'upper_bound',
                    val: range.upper_bound === Infinity ? 0 : range.upper_bound,
                  },
                  {
                    label: 'Input $/M',
                    field: 'input_per_m',
                    val: range.input_per_m,
                  },
                  {
                    label: 'Output $/M',
                    field: 'output_per_m',
                    val: range.output_per_m,
                  },
                  {
                    label: 'Cached $/M',
                    field: 'cached_per_m',
                    val: range.cached_per_m || 0,
                  },
                  {
                    label: 'Cache Write $/M',
                    field: 'cache_write_per_m',
                    val: range.cache_write_per_m || 0,
                  },
                ].map(({ label, field, val }) => (
                  <div key={field} className="flex flex-col gap-0.5">
                    <label className="font-body text-text-secondary text-[10px] font-medium">
                      {label}
                    </label>
                    <input
                      className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-full rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
                      type="number"
                      step="0.000001"
                      value={val}
                      onChange={(e) => {
                        const r = [...mCfg.pricing.range];
                        const v =
                          field === 'upper_bound'
                            ? parseFloat(e.target.value) === 0
                              ? Infinity
                              : parseFloat(e.target.value)
                            : parseFloat(e.target.value);
                        r[idx] = {
                          ...range,
                          [field]: Number.isFinite(v) ? v : field === 'upper_bound' ? Infinity : 0,
                        };
                        updateModelConfig(modelId, {
                          pricing: { ...mCfg.pricing, range: r },
                        });
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
          ))}
          {(!mCfg.pricing.range || mCfg.pricing.range.length === 0) && (
            <div className="text-text-muted py-2 text-center text-[11px] italic">
              No ranges defined.
            </div>
          )}
        </div>
      )}

      {mCfg.pricing?.source === 'per_request' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-0.5">
            <label className="font-body text-text-secondary text-[11px] font-medium">
              Cost Per Request ($)
            </label>
            <input
              className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-full rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
              type="number"
              step="0.000001"
              min="0"
              value={mCfg.pricing.amount || 0}
              onChange={(e) =>
                updateModelConfig(modelId, {
                  pricing: {
                    ...mCfg.pricing,
                    amount: parseFloat(e.target.value) || 0,
                  },
                })
              }
            />
          </div>
          <span className="font-body text-text-muted text-[11px] italic">
            Flat fee per API call, regardless of token count.
          </span>
        </div>
      )}

      {mCfg.pricing?.source === 'per_second' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-0.5">
            <label className="font-body text-text-secondary text-[11px] font-medium">
              Cost Per Second ($)
            </label>
            <input
              className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-full rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
              type="number"
              step="0.000001"
              min="0"
              value={mCfg.pricing.amount || 0}
              onChange={(e) =>
                updateModelConfig(modelId, {
                  pricing: {
                    ...mCfg.pricing,
                    amount: parseFloat(e.target.value) || 0,
                  },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="font-body text-text-secondary text-[11px] font-medium">
              Rate Overrides
            </span>
            {(mCfg.pricing.rates ?? []).map((rate: PerSecondRate, index: number) => (
              <div key={index} className="flex items-center gap-1.5">
                <input
                  aria-label="Resolution"
                  placeholder="Any resolution"
                  className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-32 rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
                  value={rate.resolution ?? ''}
                  onChange={(e) =>
                    updateRate(index, {
                      resolution: e.target.value || undefined,
                    })
                  }
                />
                <select
                  aria-label="Audio"
                  className={FIELD_CLS}
                  value={audioOptionValue(rate.audio)}
                  onChange={(e) =>
                    updateRate(index, {
                      audio: audioFromOption(e.target.value),
                    })
                  }
                >
                  <option value="any">Any audio</option>
                  <option value="yes">With audio</option>
                  <option value="no">Without audio</option>
                </select>
                <input
                  aria-label="Rate amount"
                  type="number"
                  step="0.000001"
                  min="0"
                  className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-28 rounded-sm border px-2 py-1 text-[12px] leading-none outline-none"
                  value={rate.amount}
                  onChange={(e) =>
                    updateRate(index, {
                      amount: parseFloat(e.target.value) || 0,
                    })
                  }
                />
                <button
                  type="button"
                  aria-label="Remove rate"
                  className="text-text-muted hover:text-danger"
                  onClick={() => setRates(rates.filter((_, i) => i !== index))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="font-body text-primary flex w-fit items-center gap-1 text-[11px]"
              onClick={() => setRates([...rates, { amount: mCfg.pricing?.amount || 0 }])}
            >
              <Plus size={12} /> Add rate
            </button>
          </div>
          <span className="font-body text-text-muted text-[11px] italic">
            Per-second price in USD. Rate overrides apply to requests matching their resolution and
            audio.
          </span>
        </div>
      )}
    </div>
  );
}
