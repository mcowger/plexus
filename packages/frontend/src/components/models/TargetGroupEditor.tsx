import { ChevronDown, ChevronRight, ChevronUp, GripVertical, Plus, Trash2 } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

import { useMediaQuery } from '../../hooks/useMediaQuery';
import { AliasTargetGroup } from '../../lib/api';
import { dedupeModels, getModelOptionKey } from '../../lib/modelOptions';
import { ActionMenu, type ActionMenuItem } from '../ui/ActionMenu';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';

interface TargetGroupEditorProps {
  groups: AliasTargetGroup[];
  providers: Array<{ id: string; name: string }>;
  availableModels: Array<{ id: string; providerId: string; name: string }>;
  availableAliases: string[];
  onChange: (groups: AliasTargetGroup[]) => void;
}

import { SELECTOR_LABELS } from '../../lib/selectors';

const SELECT_CLASS =
  'font-body text-text bg-bg-glass border-border-glass focus:border-primary min-w-0 rounded-sm border px-1.5 py-[3px] text-sm outline-none h-10 sm:h-[26px] sm:text-xs';
// 36px touch target on mobile; compact on sm+
const ICON_BTN_CLASS = 'min-h-9 min-w-9 p-2 sm:min-h-0 sm:min-w-0 sm:p-0.5';

const moveItem = <T,>(items: T[], from: number, to: number): T[] => {
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
};

export const TargetGroupEditor: React.FC<TargetGroupEditorProps> = ({
  groups,
  providers,
  availableModels,
  availableAliases,
  onChange,
}) => {
  const [dragState, setDragState] = useState<{
    mode: 'group' | 'target';
    groupIdx: number;
    targetIdx?: number;
  } | null>(null);
  const [dragOver, setDragOver] = useState<{
    mode: 'group' | 'target';
    groupIdx: number;
    targetIdx?: number;
  } | null>(null);
  // Collapsed flags parallel to `groups`. Missing entries default to collapsed
  // only on mobile, and only for groups after the first. Desktop starts expanded.
  const [collapsedFlags, setCollapsedFlags] = useState<boolean[]>([]);
  const isSmUp = useMediaQuery('(min-width: 640px)');

  // A group with an incomplete target is never hidden, so it can't be saved unnoticed.
  const forcedOpen = groups.map((group) =>
    group.targets.some((t) => (t.alias !== undefined ? !t.alias : !t.provider || !t.model))
  );
  const resolvedCollapsed = groups.map((_, i) =>
    forcedOpen[i] ? false : (collapsedFlags[i] ?? (!isSmUp && i > 0))
  );

  // Expand a group whose target count grows from outside (e.g. Auto Add).
  // Edits made here record their counts in setGroups, so reorders/removals
  // never look like growth.
  const prevTargetCounts = useRef(groups.map((g) => g.targets.length));
  useEffect(() => {
    const prev = prevTargetCounts.current;
    const grew = groups.map((g, i) => prev[i] !== undefined && g.targets.length > prev[i]);
    prevTargetCounts.current = groups.map((g) => g.targets.length);
    if (grew.some(Boolean)) {
      setCollapsedFlags((flags) => groups.map((_, i) => (grew[i] ? false : flags[i])) as boolean[]);
    }
  }, [groups]);

  const updateCollapsed = (updater: (flags: boolean[]) => boolean[]) => {
    setCollapsedFlags(updater(resolvedCollapsed));
  };

  const setGroups = (updater: (prev: AliasTargetGroup[]) => AliasTargetGroup[]) => {
    const next = updater([...groups]);
    prevTargetCounts.current = next.map((g) => g.targets.length);
    onChange(next);
  };

  const addGroup = () => {
    updateCollapsed((flags) => [...flags, false]);
    setGroups((prev) => [
      ...prev,
      { name: `Group ${prev.length + 1}`, selector: 'random', targets: [] },
    ]);
  };

  const removeGroup = (groupIdx: number) => {
    updateCollapsed((flags) => {
      const remaining = flags.filter((_, i) => i !== groupIdx);
      return remaining.length === 1 ? [false] : remaining;
    });
    setGroups((prev) => prev.filter((_, i) => i !== groupIdx));
  };

  const updateGroupField = <K extends keyof AliasTargetGroup>(
    groupIdx: number,
    field: K,
    value: AliasTargetGroup[K]
  ) => {
    setGroups((prev) => {
      const next = [...prev];
      next[groupIdx] = { ...next[groupIdx], [field]: value };
      return next;
    });
  };

  const addTarget = (groupIdx: number) => {
    setGroups((prev) => {
      const next = [...prev];
      next[groupIdx] = {
        ...next[groupIdx],
        targets: [...next[groupIdx].targets, { provider: '', model: '', enabled: true }],
      };
      return next;
    });
  };

  const removeTarget = (groupIdx: number, targetIdx: number) => {
    setGroups((prev) => {
      const next = [...prev];
      next[groupIdx] = {
        ...next[groupIdx],
        targets: next[groupIdx].targets.filter((_, i) => i !== targetIdx),
      };
      return next;
    });
  };

  const updateTarget = (
    groupIdx: number,
    targetIdx: number,
    field: 'provider' | 'model' | 'enabled',
    value: string | boolean
  ) => {
    setGroups((prev) => {
      const next = [...prev];
      const targets = [...next[groupIdx].targets];
      if (field === 'provider') {
        targets[targetIdx] = { provider: value as string, model: '', enabled: true };
      } else if (field === 'model') {
        targets[targetIdx] = { ...targets[targetIdx], model: value as string };
      } else {
        targets[targetIdx] = { ...targets[targetIdx], enabled: value as boolean };
      }
      next[groupIdx] = { ...next[groupIdx], targets };
      return next;
    });
  };

  const setTargetAlias = (groupIdx: number, targetIdx: number, alias: string) => {
    setGroups((prev) => {
      const next = [...prev];
      const targets = [...next[groupIdx].targets];
      targets[targetIdx] = { alias, enabled: true };
      next[groupIdx] = { ...next[groupIdx], targets };
      return next;
    });
  };

  const setTargetType = (groupIdx: number, targetIdx: number, type: 'model' | 'alias') => {
    setGroups((prev) => {
      const next = [...prev];
      const targets = [...next[groupIdx].targets];
      targets[targetIdx] =
        type === 'alias'
          ? { alias: availableAliases[0] ?? '', enabled: true }
          : { provider: '', model: '', enabled: true };
      next[groupIdx] = { ...next[groupIdx], targets };
      return next;
    });
  };

  const moveTarget = (groupIdx: number, targetIdx: number, direction: 'up' | 'down') => {
    setGroups((prev) => {
      const next = [...prev];
      const targets = [...next[groupIdx].targets];
      const newIdx = direction === 'up' ? targetIdx - 1 : targetIdx + 1;
      if (newIdx < 0 || newIdx >= targets.length) return prev;
      const [moved] = targets.splice(targetIdx, 1);
      targets.splice(newIdx, 0, moved);
      next[groupIdx] = { ...next[groupIdx], targets };
      return next;
    });
  };

  const moveGroup = (groupIdx: number, direction: 'up' | 'down') => {
    const newIdx = direction === 'up' ? groupIdx - 1 : groupIdx + 1;
    if (newIdx < 0 || newIdx >= groups.length) return;
    setGroups((prev) => moveItem(prev, groupIdx, newIdx));
    updateCollapsed((flags) => moveItem(flags, groupIdx, newIdx));
  };

  // Drag-and-drop handlers
  const handleDragStart = (
    e: React.DragEvent,
    mode: 'group' | 'target',
    groupIdx: number,
    targetIdx?: number
  ) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', JSON.stringify({ mode, groupIdx, targetIdx }));
    setDragState({ mode, groupIdx, targetIdx });
  };

  const handleDragOver = (
    e: React.DragEvent,
    mode: 'group' | 'target',
    groupIdx: number,
    targetIdx?: number
  ) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOver({ mode, groupIdx, targetIdx });
  };

  const handleDrop = (
    e: React.DragEvent,
    destMode: 'group' | 'target',
    destGroupIdx: number,
    destTargetIdx?: number
  ) => {
    e.preventDefault();
    const src = JSON.parse(e.dataTransfer.getData('text/plain')) as {
      mode: 'group' | 'target';
      groupIdx: number;
      targetIdx?: number;
    };

    setDragState(null);
    setDragOver(null);

    // A group can only be dropped onto another group
    if (src.mode === 'group' && destMode !== 'group') return;

    if (src.mode === 'group') {
      if (src.groupIdx === destGroupIdx) return;
      setGroups((prev) => moveItem(prev, src.groupIdx, destGroupIdx));
      updateCollapsed((flags) => moveItem(flags, src.groupIdx, destGroupIdx));
      return;
    }

    setGroups((prev) => {
      const next = [...prev];

      // target mode
      if (src.groupIdx === destGroupIdx && src.targetIdx === destTargetIdx) return prev;
      const srcTargets = [...next[src.groupIdx].targets];
      const [moved] = srcTargets.splice(src.targetIdx!, 1);
      next[src.groupIdx] = { ...next[src.groupIdx], targets: srcTargets };

      const destTargets = [...next[destGroupIdx].targets];
      const insertAt = destTargetIdx !== undefined ? destTargetIdx : destTargets.length;
      destTargets.splice(insertAt, 0, moved);
      next[destGroupIdx] = { ...next[destGroupIdx], targets: destTargets };
      return next;
    });
  };

  const handleDragEnd = () => {
    setDragState(null);
    setDragOver(null);
  };

  return (
    <div className={`flex flex-col ${isSmUp ? 'gap-3' : ''}`}>
      {groups.map((group, groupIdx) => {
        const isGroupDrag = dragState?.mode === 'group' && dragState.groupIdx === groupIdx;
        const isGroupDragOver = dragOver?.mode === 'group' && dragOver.groupIdx === groupIdx;
        const collapsed = resolvedCollapsed[groupIdx];
        const enabledCount = group.targets.filter((t) => t.enabled !== false).length;
        const strategyLabel = SELECTOR_LABELS[group.selector] ?? group.selector;
        const summary = `${group.name || 'Untitled group'} · ${strategyLabel} · ${group.targets.length} ${group.targets.length === 1 ? 'target' : 'targets'} (${enabledCount} enabled)`;
        const toggleCollapsed = () =>
          updateCollapsed((flags) => flags.map((v, i) => (i === groupIdx ? !v : v)));
        const toggleTitle = forcedOpen[groupIdx]
          ? 'Finish incomplete targets before collapsing'
          : collapsed
            ? 'Expand group'
            : 'Collapse group';

        const groupMenuItems: ActionMenuItem[] = [
          {
            label: 'Move up',
            onSelect: () => moveGroup(groupIdx, 'up'),
            disabled: groupIdx === 0,
          },
          {
            label: 'Move down',
            onSelect: () => moveGroup(groupIdx, 'down'),
            disabled: groupIdx === groups.length - 1,
          },
          ...(groups.length > 1
            ? [
                {
                  label: 'Remove group',
                  onSelect: () => removeGroup(groupIdx),
                  danger: true,
                },
              ]
            : []),
        ];

        const toggleButton = (
          <button
            type="button"
            onClick={toggleCollapsed}
            disabled={forcedOpen[groupIdx]}
            aria-expanded={!collapsed}
            title={toggleTitle}
            className={`hover:text-primary text-text-secondary disabled:hover:text-text-secondary transition-colors disabled:opacity-30 ${ICON_BTN_CLASS}`}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>
        );

        const groupHeader = isSmUp ? (
          <div
            className={`flex items-center gap-2 px-3 py-2 ${collapsed ? '' : 'border-b'}`}
            style={{ borderColor: 'var(--color-border-glass)' }}
          >
            {toggleButton}
            <div className="text-text-secondary opacity-60">
              <GripVertical size={14} />
            </div>
            {collapsed ? (
              <span
                className="font-body text-text min-w-0 flex-1 truncate text-sm font-medium"
                title={summary}
              >
                {summary}
              </span>
            ) : (
              <input
                className="font-body text-text bg-bg-glass border-border-glass focus:border-primary min-w-0 flex-1 rounded-sm border px-2 py-1 text-sm font-medium outline-none"
                value={group.name}
                onChange={(e) => updateGroupField(groupIdx, 'name', e.target.value)}
                placeholder="Group name"
              />
            )}
            {!collapsed && (
              <select
                className="font-body text-text bg-bg-glass border-border-glass focus:border-primary rounded-sm border px-2 py-1 text-xs outline-none"
                value={group.selector}
                onChange={(e) => updateGroupField(groupIdx, 'selector', e.target.value)}
              >
                {Object.entries(SELECTOR_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            )}
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => moveGroup(groupIdx, 'up')}
                disabled={groupIdx === 0}
                className={`hover:text-primary disabled:hover:text-text-secondary transition-colors disabled:opacity-30 ${ICON_BTN_CLASS}`}
                title="Move group up"
              >
                <ChevronUp size={14} />
              </button>
              <button
                type="button"
                onClick={() => moveGroup(groupIdx, 'down')}
                disabled={groupIdx === groups.length - 1}
                className={`hover:text-primary disabled:hover:text-text-secondary transition-colors disabled:opacity-30 ${ICON_BTN_CLASS}`}
                title="Move group down"
              >
                <ChevronDown size={14} />
              </button>
            </div>
            {groups.length > 1 && (
              <button
                type="button"
                onClick={() => removeGroup(groupIdx)}
                className="hover:text-danger text-text-secondary shrink-0 p-1 transition-colors"
                title="Remove group"
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-1 py-1">
            {toggleButton}
            {collapsed ? (
              <button
                type="button"
                onClick={toggleCollapsed}
                className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <span className="font-body text-text truncate text-sm font-semibold">
                  {group.name || 'Untitled group'}
                </span>
                <span className="text-text-muted shrink-0 text-xs">
                  · {strategyLabel} · {enabledCount}/{group.targets.length} on
                </span>
              </button>
            ) : (
              <>
                <input
                  className="font-body text-text bg-bg-glass border-border-glass focus:border-primary h-10 min-w-0 flex-1 rounded-sm border px-2 text-sm font-semibold outline-none"
                  value={group.name}
                  onChange={(e) => updateGroupField(groupIdx, 'name', e.target.value)}
                  placeholder="Group name"
                  aria-label="Group name"
                />
                <select
                  className="font-body text-text bg-bg-glass border-border-glass focus:border-primary h-10 max-w-[40%] min-w-0 rounded-sm border px-2 text-sm outline-none"
                  value={group.selector}
                  onChange={(e) => updateGroupField(groupIdx, 'selector', e.target.value)}
                  aria-label="Selection strategy"
                >
                  {Object.entries(SELECTOR_LABELS).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </>
            )}
            <ActionMenu label="Group actions" items={groupMenuItems} />
          </div>
        );

        return (
          <div
            key={groupIdx}
            draggable={isSmUp}
            onDragStart={(e) => handleDragStart(e, 'group', groupIdx)}
            onDragOver={(e) => handleDragOver(e, 'group', groupIdx)}
            onDrop={(e) => handleDrop(e, 'group', groupIdx)}
            onDragEnd={handleDragEnd}
            className={
              isSmUp
                ? 'rounded border transition-all duration-200'
                : 'border-border-glass border-t first:border-t-0'
            }
            style={
              isSmUp
                ? {
                    borderColor: isGroupDragOver ? 'var(--color-primary)' : 'transparent',
                    borderWidth: isGroupDragOver ? '2px' : '1px',
                    backgroundColor: 'transparent',
                    opacity: isGroupDrag ? 0.5 : 1,
                    cursor: 'grab',
                  }
                : undefined
            }
          >
            {groupHeader}

            {/* Targets list */}
            {!collapsed && (
              <div className={isSmUp ? 'flex flex-col gap-1 py-2 pr-1 pl-4' : 'flex flex-col pb-1'}>
                {group.targets.length === 0 && (
                  <div className="text-text-muted py-1 text-xs italic">
                    No targets in this group
                  </div>
                )}
                {group.targets.map((target, targetIdx) => {
                  const isTargetDrag =
                    dragState?.mode === 'target' &&
                    dragState.groupIdx === groupIdx &&
                    dragState.targetIdx === targetIdx;
                  const isTargetDragOver =
                    dragOver?.mode === 'target' &&
                    dragOver.groupIdx === groupIdx &&
                    dragOver.targetIdx === targetIdx;
                  const isAliasTarget = !!target.alias;
                  const modelOptions = isAliasTarget
                    ? []
                    : dedupeModels(
                        availableModels.filter((model) => model.providerId === target.provider)
                      ).filter(
                        (model) =>
                          model.id === target.model ||
                          !groups.some((candidateGroup, candidateGroupIdx) =>
                            candidateGroup.targets.some(
                              (candidateTarget, candidateTargetIdx) =>
                                (candidateGroupIdx !== groupIdx ||
                                  candidateTargetIdx !== targetIdx) &&
                                !candidateTarget.alias &&
                                getModelOptionKey(
                                  candidateTarget.provider,
                                  candidateTarget.model
                                ) === getModelOptionKey(model.providerId, model.id)
                            )
                          )
                      );
                  // A target can reference a model that is no longer (or never was)
                  // listed on its provider (e.g. pruned provider models, OpenRouter-style
                  // passthrough). Without a matching <option>, the <select> falls back
                  // to the "Model..." placeholder and the configured value looks lost.
                  // Keep the current value visible so it can be reviewed and saved.
                  if (
                    !isAliasTarget &&
                    target.model &&
                    !modelOptions.some((model) => model.id === target.model)
                  ) {
                    modelOptions.unshift({
                      id: target.model,
                      providerId: target.provider ?? '',
                      name: `${target.model} (not on provider)`,
                    });
                  }

                  const typeSelect = (
                    <select
                      className={SELECT_CLASS}
                      value={isAliasTarget ? 'alias' : 'model'}
                      onChange={(e) =>
                        setTargetType(groupIdx, targetIdx, e.target.value as 'model' | 'alias')
                      }
                    >
                      <option value="model">Model</option>
                      <option value="alias">Alias</option>
                    </select>
                  );
                  const enabledSwitch = (
                    <Switch
                      checked={target.enabled !== false}
                      onChange={(val) => updateTarget(groupIdx, targetIdx, 'enabled', val)}
                      size="sm"
                      aria-label="Target enabled"
                    />
                  );
                  const aliasSelect = (
                    <select
                      className={`${SELECT_CLASS} min-w-0 flex-1`}
                      value={target.alias ?? ''}
                      onChange={(e) => setTargetAlias(groupIdx, targetIdx, e.target.value)}
                    >
                      <option value="">Alias...</option>
                      {availableAliases.map((aliasSlug) => (
                        <option key={aliasSlug} value={aliasSlug}>
                          {aliasSlug}
                        </option>
                      ))}
                    </select>
                  );
                  const providerSelect = (
                    <select
                      className={`${SELECT_CLASS} min-w-0 flex-1`}
                      value={target.provider ?? ''}
                      onChange={(e) =>
                        updateTarget(groupIdx, targetIdx, 'provider', e.target.value)
                      }
                    >
                      <option value="">Provider...</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  );
                  const modelSelect = (
                    <select
                      className={`${SELECT_CLASS} min-w-0 ${isSmUp ? 'flex-[2]' : 'w-full'}`}
                      value={target.model ?? ''}
                      onChange={(e) => updateTarget(groupIdx, targetIdx, 'model', e.target.value)}
                      disabled={!target.provider}
                    >
                      <option value="">Model...</option>
                      {modelOptions.map((model) => (
                        <option
                          key={getModelOptionKey(model.providerId, model.id)}
                          value={model.id}
                        >
                          {model.name}
                        </option>
                      ))}
                    </select>
                  );

                  if (!isSmUp) {
                    const targetMenuItems: ActionMenuItem[] = [
                      {
                        label: 'Move up',
                        onSelect: () => moveTarget(groupIdx, targetIdx, 'up'),
                        disabled: targetIdx === 0,
                      },
                      {
                        label: 'Move down',
                        onSelect: () => moveTarget(groupIdx, targetIdx, 'down'),
                        disabled: targetIdx === group.targets.length - 1,
                      },
                      {
                        label: isAliasTarget ? 'Use provider model instead' : 'Use alias instead',
                        onSelect: () =>
                          setTargetType(groupIdx, targetIdx, isAliasTarget ? 'model' : 'alias'),
                      },
                      {
                        label: 'Remove target',
                        onSelect: () => removeTarget(groupIdx, targetIdx),
                        danger: true,
                      },
                    ];

                    return (
                      <div
                        key={targetIdx}
                        className="border-border-glass flex items-start gap-2 border-b py-2 last:border-b-0"
                      >
                        <span className="text-text-muted w-6 shrink-0 pt-3 text-center text-xs tabular-nums">
                          {targetIdx + 1}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <div className="flex items-center gap-2">
                            {isAliasTarget ? aliasSelect : providerSelect}
                            {enabledSwitch}
                            <ActionMenu label="Target actions" items={targetMenuItems} />
                          </div>
                          {!isAliasTarget && modelSelect}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={targetIdx}
                      draggable={true}
                      onDragStart={(e) => {
                        e.stopPropagation();
                        handleDragStart(e, 'target', groupIdx, targetIdx);
                      }}
                      onDragOver={(e) => {
                        e.stopPropagation();
                        handleDragOver(e, 'target', groupIdx, targetIdx);
                      }}
                      onDrop={(e) => {
                        e.stopPropagation();
                        handleDrop(e, 'target', groupIdx, targetIdx);
                      }}
                      onDragEnd={handleDragEnd}
                      className="hover:bg-bg-hover flex items-center gap-2 rounded px-2 py-1.5 transition-all duration-150"
                      style={{
                        backgroundColor: isTargetDrag
                          ? 'transparent'
                          : isTargetDragOver
                            ? 'rgba(245, 158, 11, 0.05)'
                            : undefined,
                        border: isTargetDrag
                          ? '1px dashed var(--color-border-glass)'
                          : isTargetDragOver
                            ? '1px solid var(--color-primary)'
                            : '1px solid transparent',
                        opacity: isTargetDrag ? 0.5 : 1,
                        cursor: 'grab',
                      }}
                    >
                      <div className="text-text-secondary opacity-50">
                        <GripVertical size={13} />
                      </div>
                      <div className="flex items-center gap-0.5 opacity-60">
                        <button
                          type="button"
                          onClick={() => moveTarget(groupIdx, targetIdx, 'up')}
                          disabled={targetIdx === 0}
                          className={`hover:text-primary transition-colors disabled:opacity-20 ${ICON_BTN_CLASS}`}
                        >
                          <ChevronUp size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveTarget(groupIdx, targetIdx, 'down')}
                          disabled={targetIdx === group.targets.length - 1}
                          className={`hover:text-primary transition-colors disabled:opacity-20 ${ICON_BTN_CLASS}`}
                        >
                          <ChevronDown size={13} />
                        </button>
                      </div>
                      {typeSelect}
                      {isAliasTarget ? (
                        aliasSelect
                      ) : (
                        <>
                          {providerSelect}
                          {modelSelect}
                        </>
                      )}
                      <div className="flex">{enabledSwitch}</div>
                      <button
                        type="button"
                        onClick={() => removeTarget(groupIdx, targetIdx)}
                        className="hover:text-danger text-text-secondary p-1 transition-colors"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  );
                })}

                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => addTarget(groupIdx)}
                  leftIcon={<Plus size={13} />}
                  className={`text-text-secondary hover:text-text mt-1 justify-start text-xs ${isSmUp ? '' : 'ml-6'}`}
                >
                  Add target
                </Button>
              </div>
            )}
          </div>
        );
      })}

      <Button
        size="sm"
        variant="secondary"
        onClick={addGroup}
        leftIcon={<Plus size={14} />}
        className={`self-start ${isSmUp ? '' : 'mt-2'}`}
      >
        Add Target Group
      </Button>
    </div>
  );
};
