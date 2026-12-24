import { findMatchingCooldown, formatMsToMinSec, isQuotaCooldownExempt } from '@plexus/shared';
import {
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Link2,
  Loader2,
  Pencil,
  Play,
} from 'lucide-react';
import React, { useState } from 'react';

import { useToast } from '../../contexts/ToastContext';
import { getAliasTestApiTypes } from '../../lib/aliasTest';
import type { Alias, AliasTargetGroup, Cooldown, Provider } from '../../lib/api';
import { copyToClipboard } from '../../lib/clipboard';
import { getAliasProviderLabels, getAliasTargetCount } from '../../lib/modelList';
import { dedupeStrings } from '../../lib/modelOptions';
import { SELECTOR_LABELS } from '../../lib/selectors';
import { ActionMenu } from '../ui/ActionMenu';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { Switch } from '../ui/Switch';
import { ModelTypeBadge } from './ModelTypeBadge';

interface Props {
  alias: Alias;
  providers: Provider[];
  cooldowns: Cooldown[];
  testStates: Record<string, any>;
  onEdit: (alias: Alias) => void;
  onDelete: (alias: Alias) => void;
  onToggleTarget: (
    alias: Alias,
    groupIndex: number,
    targetIndex: number,
    newState: boolean
  ) => void;
  onTestTarget: (
    aliasId: string,
    testKey: string,
    provider: string,
    model: string,
    types: string[]
  ) => void;
  onDismissTestMessage: (testKey: string) => void;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const countUnavailableTargets = (
  groups: AliasTargetGroup[],
  providers: Provider[],
  cooldowns: Cooldown[]
) =>
  groups.reduce(
    (count, group) =>
      count +
      group.targets.filter((t) => {
        if (t.alias || t.enabled === false) return false;
        const provider = providers.find((p) => p.id === t.provider);
        return (
          provider?.enabled === false ||
          !!findMatchingCooldown(
            cooldowns,
            t.provider,
            t.model,
            isQuotaCooldownExempt(provider?.models, t.model)
          )
        );
      }).length,
    0
  );

export const AliasMobileCard: React.FC<Props> = ({
  alias,
  providers,
  cooldowns,
  testStates,
  onEdit,
  onDelete,
  onToggleTarget,
  onTestTarget,
  onDismissTestMessage,
}) => {
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();
  const providerCount = getAliasProviderLabels(alias, providers).length;
  const targetCount = getAliasTargetCount(alias);
  const unavailableCount = countUnavailableTargets(alias.target_groups, providers, cooldowns);
  const aliasNames = dedupeStrings(alias.aliases ?? []);
  const firstTargetGroup = alias.target_groups[0];
  const testApiTypes = getAliasTestApiTypes(alias.type);

  const copyText = async (text: string, what: string) => {
    if (await copyToClipboard(text)) toast.success(`${what} copied`);
    else toast.error(`Could not copy ${what.toLowerCase()}`);
  };

  const menuItems = [
    { label: 'Edit', onSelect: () => onEdit(alias) },
    { label: 'Copy ID', onSelect: () => void copyText(alias.id, 'ID') },
    ...(firstTargetGroup
      ? [
          {
            label: 'Copy direct path',
            onSelect: () =>
              void copyText(`direct/${alias.id}/${firstTargetGroup.name}`, 'Direct path'),
          },
        ]
      : []),
    { label: 'Delete', onSelect: () => onDelete(alias), danger: true },
  ];

  return (
    <article className="border-border-glass border-b first:pt-0 last:border-b-0">
      <div className="flex items-start gap-1">
        <button
          type="button"
          onClick={() => setExpanded((open) => !open)}
          aria-expanded={expanded}
          className="flex min-h-11 min-w-0 flex-1 flex-col gap-1 py-3 text-left"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-heading text-text min-w-0 text-sm font-semibold break-all">
              {alias.id}
            </span>
            <ModelTypeBadge type={alias.type} />
            {alias.metadata && (
              <span className="border-border-glass text-primary inline-flex rounded border px-2 py-0.5 text-[10px] font-medium tracking-wider uppercase">
                {alias.metadata.source}
              </span>
            )}
          </span>
          <span className="text-text-muted flex flex-wrap items-center gap-x-2 text-xs">
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>
              {plural(providerCount, 'provider')} · {plural(targetCount, 'target')}
            </span>
            {unavailableCount > 0 && (
              <span className="text-danger flex items-center gap-1">
                <AlertTriangle size={11} />
                {unavailableCount} unavailable
              </span>
            )}
          </span>
        </button>
        <ActionMenu label={`Actions for ${alias.id}`} items={menuItems} className="mt-1.5" />
      </div>

      {expanded && (
        <div className="pb-3 pl-1">
          {aliasNames.length > 0 && (
            <div className="text-text-muted mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span>Aliases</span>
              {aliasNames.map((a) => (
                <span key={a} className="text-text-secondary inline-flex items-center gap-1">
                  {a}
                  <CopyButton value={a} size="sm" />
                </span>
              ))}
            </div>
          )}

          {alias.target_groups.every((group) => group.targets.length === 0) ? (
            <div className="text-text-muted text-xs italic">No targets configured</div>
          ) : (
            alias.target_groups.map((group, groupIdx) => (
              <div key={`${group.name}-${groupIdx}`} className="mb-1">
                <div className="text-text-muted pt-1 text-xs font-medium">
                  {group.name} · {SELECTOR_LABELS[group.selector] ?? group.selector}
                </div>
                <div className="divide-border divide-y">
                  {group.targets.map((t, i) => {
                    const isTargetDisabled = t.enabled === false;

                    if (t.alias) {
                      return (
                        <div
                          key={`alias-${t.alias}-${i}`}
                          className={`flex items-center justify-between gap-2 py-2 ${isTargetDisabled ? 'opacity-70' : ''}`}
                        >
                          <div
                            className={`flex min-w-0 items-center gap-1 text-xs font-medium break-all ${
                              isTargetDisabled ? 'text-danger line-through' : 'text-text-secondary'
                            }`}
                          >
                            <Link2 size={12} className="text-primary shrink-0 opacity-70" />
                            alias: {t.alias}
                          </div>
                          <Switch
                            checked={t.enabled !== false}
                            onChange={(val) => onToggleTarget(alias, groupIdx, i, val)}
                            size="sm"
                            aria-label={`Enable ${t.alias}`}
                          />
                        </div>
                      );
                    }

                    const provider = providers.find((p) => p.id === t.provider);
                    const isProviderDisabled = provider?.enabled === false;
                    const isDisabled = isProviderDisabled || isTargetDisabled;
                    const testKey = `${alias.id}-${groupIdx}-${i}`;
                    const testState = testStates[testKey];
                    const cooldown = findMatchingCooldown(
                      cooldowns,
                      t.provider,
                      t.model,
                      isQuotaCooldownExempt(provider?.models, t.model)
                    );
                    const cooldownText = cooldown
                      ? formatMsToMinSec(cooldown.timeRemainingMs, cooldown.lastError)
                      : '';

                    return (
                      <div
                        key={`${t.provider}-${t.model}-${i}`}
                        className={`py-2 ${isDisabled ? 'opacity-70' : ''}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-text-muted text-[11px] break-all">
                              {t.provider || 'No provider'}
                            </div>
                            <div
                              className={`text-sm font-medium break-all ${
                                isDisabled ? 'text-danger line-through' : 'text-text-secondary'
                              }`}
                            >
                              {t.model || 'No model'}
                            </div>
                            {isProviderDisabled && (
                              <div className="text-danger mt-1 text-[11px]">Provider disabled</div>
                            )}
                            {cooldown && (
                              <div className="text-warning mt-1 text-[11px] font-medium">
                                Cooldown ({cooldownText})
                              </div>
                            )}
                            {testState?.showResult && testState.message && (
                              <div
                                className={`mt-1 text-[11px] italic ${
                                  testState.result === 'success' ? 'text-success' : 'text-danger'
                                }`}
                              >
                                {testState.message}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (isDisabled || !testApiTypes || !t.provider || !t.model) return;
                                onTestTarget(alias.id, testKey, t.provider, t.model, testApiTypes);
                              }}
                              disabled={isDisabled || !testApiTypes}
                              className="text-primary hover:bg-bg-hover flex h-9 w-9 items-center justify-center rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                              aria-label={`Test ${alias.id} ${group.name} target ${i + 1}`}
                            >
                              {testState?.loading ? (
                                <Loader2 size={14} className="animate-spin" />
                              ) : testState?.showResult && testState.result === 'success' ? (
                                <CheckCircle size={14} className="text-success" />
                              ) : testState?.showResult && testState.result === 'error' ? (
                                <AlertTriangle size={14} className="text-danger" />
                              ) : (
                                <Play size={14} />
                              )}
                            </button>
                            <Switch
                              checked={t.enabled !== false}
                              onChange={(val) => onToggleTarget(alias, groupIdx, i, val)}
                              size="sm"
                              disabled={isProviderDisabled}
                              aria-label={`Enable ${t.provider} ${t.model}`}
                            />
                          </div>
                        </div>
                        {testState?.showMessage && testState.message && (
                          <div
                            onClick={(e) => {
                              e.stopPropagation();
                              onDismissTestMessage(testKey);
                            }}
                            className={`mt-2 cursor-pointer rounded border px-2 py-1 ${
                              testState.result === 'error'
                                ? 'border-danger/30 bg-danger/10'
                                : 'border-success/30 bg-success/10'
                            }`}
                            title="Click to dismiss"
                          >
                            <span
                              className={`text-[11px] italic ${
                                testState.result === 'error' ? 'text-danger' : 'text-success'
                              }`}
                            >
                              {testState.message} [×]
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}

          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="text-text-muted text-xs">
              Priority: {alias.priority || 'selector'}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onEdit(alias)}
              leftIcon={<Pencil size={12} />}
            >
              Edit
            </Button>
          </div>
        </div>
      )}
    </article>
  );
};
