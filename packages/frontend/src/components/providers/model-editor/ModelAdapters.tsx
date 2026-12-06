import { ChevronDown, ChevronRight } from 'lucide-react';

import { Badge } from '../../ui/Badge';
import { ReasoningRewriteRulesEditor } from '../ReasoningRewriteRulesEditor';
import {
  CACHE_RESPONSES_INSTRUCTIONS_ADAPTER,
  getAdapterName,
  KNOWN_ADAPTERS,
  normalizeAdapterEntries,
} from './adapter-utils';
import { CacheResponsesInstructionsControl } from './CacheResponsesInstructionsControl';
import { GPT5_SUPPRESSION_ADAPTER, isGpt5Model } from './constants';
import { ModelOverrideRules } from './ModelOverrideRules';
import type { ModelConfig } from './types';

const MANUAL_ADAPTERS = KNOWN_ADAPTERS.filter(
  (adapter) => adapter.value !== CACHE_RESPONSES_INSTRUCTIONS_ADAPTER
);

interface Props {
  modelId: string;
  modelConfig: ModelConfig;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  updateModelConfig: (modelId: string, updates: any) => void;
}

export function ModelAdapters({
  modelId,
  modelConfig,
  isOpen,
  setIsOpen,
  updateModelConfig,
}: Props) {
  const modelAdapters = normalizeAdapterEntries(modelConfig.adapter);

  return (
    <div className="flex flex-col">
      <div
        className="hover:bg-bg-hover -mx-1 flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1.5"
        onClick={() => setIsOpen(!isOpen)}
      >
        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className="font-body text-text-secondary flex-1 text-[12px] font-medium">
          Model Adapters
        </span>
        {modelAdapters.length > 0 ? (
          <Badge status="neutral" style={{ fontSize: '10px', padding: '2px 8px' }}>
            {modelAdapters.length}
          </Badge>
        ) : null}
      </div>
      {isOpen && (
        <div className="border-border-glass mt-1 ml-5 grid grid-cols-1 gap-1 border-l pl-3 sm:grid-cols-2">
          {isGpt5Model(modelId) && (
            <label
              style={{
                gridColumn: '1 / -1',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '8px',
                cursor: 'pointer',
                padding: '4px 0',
              }}
            >
              <input
                type="checkbox"
                checked={
                  !modelAdapters.some(
                    (entry) =>
                      typeof entry !== 'string' &&
                      getAdapterName(entry) === GPT5_SUPPRESSION_ADAPTER &&
                      entry.enabled === false
                  )
                }
                style={{ marginTop: '2px', flexShrink: 0 }}
                onChange={() => {
                  const suppressionDisabled = modelAdapters.some(
                    (entry) =>
                      typeof entry !== 'string' &&
                      getAdapterName(entry) === GPT5_SUPPRESSION_ADAPTER &&
                      entry.enabled === false
                  );
                  const withoutSuppression = modelAdapters.filter(
                    (entry) => getAdapterName(entry) !== GPT5_SUPPRESSION_ADAPTER
                  );
                  const next = suppressionDisabled
                    ? withoutSuppression
                    : [
                        ...withoutSuppression,
                        {
                          name: GPT5_SUPPRESSION_ADAPTER,
                          options: {},
                          enabled: false,
                        },
                      ];
                  updateModelConfig(modelId, {
                    adapter: next.length > 0 ? next : undefined,
                  });
                }}
              />
              <div>
                <div className="font-body text-text text-[12px] font-medium">
                  Suppress Unsupported GPT-5 Options
                </div>
                <div
                  className="font-body text-text-secondary text-[11px]"
                  style={{ lineHeight: 1.35 }}
                >
                  Enabled by default. Removes generation options GPT-5 does not accept.
                </div>
              </div>
            </label>
          )}
          <CacheResponsesInstructionsControl
            entries={modelAdapters}
            onChange={(next) =>
              updateModelConfig(modelId, { adapter: next.length > 0 ? next : undefined })
            }
          />
          {MANUAL_ADAPTERS.map((adapter) => {
            const active = modelAdapters.some((entry) => getAdapterName(entry) === adapter.value);
            return (
              <label
                key={adapter.value}
                className="hover:bg-bg-hover -mx-1 flex cursor-pointer items-start gap-2 rounded-sm px-1 py-1.5"
                style={{ background: active ? 'var(--color-bg-hover)' : undefined }}
              >
                <input
                  type="checkbox"
                  checked={active}
                  style={{ marginTop: '2px', flexShrink: 0 }}
                  onChange={() => {
                    const next = active
                      ? modelAdapters.filter((entry) => getAdapterName(entry) !== adapter.value)
                      : [
                          ...modelAdapters,
                          {
                            name: adapter.value,
                            options:
                              adapter.value === 'model_override' ||
                              adapter.value === 'reasoning_rewrite'
                                ? { rules: [] }
                                : {},
                          },
                        ];
                    updateModelConfig(modelId, {
                      adapter: next.length > 0 ? next : undefined,
                    });
                  }}
                />
                <div>
                  <div className="font-body text-text text-[12px] font-medium">{adapter.label}</div>
                  <div
                    className="font-body text-text-secondary text-[11px]"
                    style={{ lineHeight: 1.35 }}
                  >
                    {adapter.description}
                  </div>
                </div>
              </label>
            );
          })}
          <ModelOverrideRules
            modelId={modelId}
            modelConfig={modelConfig}
            updateModelConfig={updateModelConfig}
          />
          <ReasoningRewriteRulesEditor
            adapters={modelAdapters}
            onChange={(next: any[]) => updateModelConfig(modelId, { adapter: next })}
          />
        </div>
      )}
    </div>
  );
}
