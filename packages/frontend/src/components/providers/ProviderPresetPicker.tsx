import {
  applyProviderPreset,
  findProviderPreset,
  findUnresolvedPresetVars,
  type PiAiQuirks,
  type ProviderCacheKeyInjection,
  type ProviderPreset,
  type ResponsesExtension,
  substitutePresetVars,
} from '@plexus/shared';
import { AlertTriangle, ExternalLink, Wand2 } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';

import { api, type Provider } from '../../lib/api';
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from '../ui/Combobox';

type PresetOption = Pick<ProviderPreset, 'id' | 'name'>;
const INPUT_CLASS =
  'w-full h-[27px] py-0 px-2 font-body text-[12px] leading-none text-text bg-bg-glass border border-border-glass rounded-sm outline-none focus:border-primary';

interface Props {
  editingProvider: Provider;
  setEditingProvider: React.Dispatch<React.SetStateAction<Provider>>;
  onSelectionChange: (selected: boolean) => void;
  /** Existing provider: keep the picker collapsed behind an external Apply Preset action. */
  isEditing?: boolean;
  /** OAuth providers authenticate differently; ordinary API presets must not change that. */
  isOAuthMode?: boolean;
  /** Whether the collapsed picker has been revealed. Ignored for new providers. */
  isRevealed?: boolean;
}

/**
 * Compact action placed beside the connection-mode toggle. The picker panel
 * itself is rendered separately by the parent so it can live inside the
 * Connection Type section instead of the top of the form.
 */
export function ApplyPresetButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title="Apply endpoints and quirks. Keeps the provider ID, name, API key, and models."
      className="font-body text-text-muted border-border-glass hover:bg-bg-hover hover:text-text focus-visible:outline-primary inline-flex items-center gap-1 rounded-md border bg-transparent px-3 py-1 text-[12px] transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <Wand2 size={12} />
      Apply Preset
    </button>
  );
}

/**
 * Preset picker for the Add/Edit Provider modal. Selecting a preset fills the
 * endpoint and compatibility settings into the draft for review before the
 * operator saves. On an existing provider the panel stays hidden until the
 * external ApplyPresetButton is clicked; it keeps the provider's identity,
 * API key, and models, and is never offered for OAuth providers.
 */
/** Draft fields a preset apply touches — snapshotted so Custom can undo it. */
interface PresetTouchedFields {
  id: string;
  name: string;
  apiBaseUrl?: string | Record<string, string>;
  apiKey: string;
  oauthProvider?: string;
  type: string | string[];
  pi_ai_provider?: string;
  pi_ai_quirks?: PiAiQuirks;
  auto_compat?: boolean;
  cacheKeyInjection?: ProviderCacheKeyInjection;
  messagesBearerAuth?: boolean;
  responsesExtensions?: ResponsesExtension[];
}

/** Minimal draft for replaying a preset apply during comparison. */
function blankPresetDraftBase() {
  return {
    id: '',
    name: '',
    apiBaseUrl: {} as string | Record<string, string>,
    apiKey: '',
    oauthProvider: '' as string | undefined,
    type: [] as string | string[],
    pi_ai_provider: undefined as string | undefined,
    pi_ai_quirks: undefined as PiAiQuirks | undefined,
    auto_compat: undefined as boolean | undefined,
    cacheKeyInjection: undefined as ProviderCacheKeyInjection | undefined,
    messagesBearerAuth: undefined as boolean | undefined,
    responsesExtensions: undefined as ResponsesExtension[] | undefined,
  };
}

/** Shallow equality for draft field comparison (arrays and maps by value). */
function isEqualValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => item === b[index])
    );
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(aRecord), ...Object.keys(bRecord)]);
    return [...keys].every((key) => isEqualValue(aRecord[key], bRecord[key]));
  }
  return a === b;
}

/** Fields whose preset-applied values Custom may restore. */
const RESTORABLE_KEYS = [
  'id',
  'name',
  'apiBaseUrl',
  'apiKey',
  'oauthProvider',
  'type',
  'pi_ai_provider',
  'pi_ai_quirks',
  'auto_compat',
  'cacheKeyInjection',
  'messagesBearerAuth',
  'responsesExtensions',
] as const;

export function ProviderPresetPicker({
  editingProvider,
  setEditingProvider,
  onSelectionChange,
  isEditing = false,
  isOAuthMode = false,
  isRevealed = true,
}: Props) {
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [appliedPreset, setAppliedPreset] = useState<ProviderPreset | null>(null);
  const [prePresetSnapshot, setPrePresetSnapshot] = useState<PresetTouchedFields | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getProviderPresets()
      .then((loaded) => {
        if (!cancelled) setPresets([...loaded].sort((a, b) => a.name.localeCompare(b.name)));
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('Failed to load provider presets', error);
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const triggerId = useId();
  const customLabel = isEditing ? 'Custom (keep current)' : 'Custom (blank)';
  const { custom, groups } = useMemo(() => {
    const custom = { id: '', name: customLabel };
    const common: PresetOption[] = [];
    const others: PresetOption[] = [];
    for (const preset of presets) (preset.common ? common : others).push(preset);
    const groups = [
      { id: 'custom', label: '', items: [custom] },
      { id: 'common', label: 'Common', items: common },
      { id: 'others', label: common.length ? 'Other presets' : '', items: others },
    ].filter((group) => group.items.length);
    return { custom, groups };
  }, [customLabel, presets]);

  const selectedPreset: ProviderPreset | undefined = selectedPresetId
    ? findProviderPreset(presets, selectedPresetId)
    : undefined;

  const handleSelect = (presetId: string) => {
    if (isEditing && isOAuthMode) return;
    setSelectedPresetId(presetId);
    onSelectionChange(!!presetId);
    setVarValues({});
    if (!presetId) {
      // Back to Custom: restore the pre-preset values, but only for fields
      // the operator hasn't touched since the preset was applied — same rule
      // as switching presets, so post-apply edits are never clobbered.
      const snapshot = prePresetSnapshot;
      const applied = appliedPreset;
      setAppliedPreset(null);
      setPrePresetSnapshot(null);
      if (snapshot && applied) {
        const appliedValues = applyProviderPreset(
          { ...blankPresetDraftBase(), ...snapshot },
          applied,
          varValues,
          undefined,
          { preserveIdentity: isEditing }
        );
        setEditingProvider((prev) => {
          const restored: Partial<Provider> = {};
          for (const key of RESTORABLE_KEYS) {
            if (isEqualValue(prev[key], appliedValues[key])) {
              (restored as Record<string, unknown>)[key] = snapshot[key];
            }
          }
          return { ...prev, ...restored };
        });
      }
      return;
    }
    const preset = findProviderPreset(presets, presetId);
    if (!preset) return;
    const previous = appliedPreset;
    if (!previous) {
      setPrePresetSnapshot({
        id: editingProvider.id,
        name: editingProvider.name,
        apiBaseUrl:
          typeof editingProvider.apiBaseUrl === 'string'
            ? editingProvider.apiBaseUrl
            : { ...(editingProvider.apiBaseUrl ?? {}) },
        apiKey: editingProvider.apiKey,
        oauthProvider: editingProvider.oauthProvider,
        type: Array.isArray(editingProvider.type)
          ? [...editingProvider.type]
          : editingProvider.type,
        pi_ai_provider: editingProvider.pi_ai_provider,
        pi_ai_quirks: editingProvider.pi_ai_quirks,
        auto_compat: editingProvider.auto_compat,
        cacheKeyInjection: editingProvider.cacheKeyInjection,
        messagesBearerAuth: editingProvider.messagesBearerAuth,
        responsesExtensions: editingProvider.responsesExtensions
          ? [...editingProvider.responsesExtensions]
          : undefined,
      });
    }
    setAppliedPreset(preset);
    setEditingProvider((prev) => {
      const applied = applyProviderPreset(prev, preset, {}, previous ?? undefined, {
        preserveIdentity: isEditing,
      });
      if (!previous) return applied;
      const sourceEdited =
        prev.pi_ai_provider !== previous.piAiProvider ||
        !isEqualValue(prev.pi_ai_quirks, previous.piAiQuirks);
      if (!sourceEdited) return applied;
      return {
        ...applied,
        pi_ai_provider: prev.pi_ai_provider,
        pi_ai_quirks: prev.pi_ai_quirks,
        auto_compat: prev.pi_ai_provider || prev.pi_ai_quirks ? prev.auto_compat : false,
      };
    });
  };

  const handleVarChange = (preset: ProviderPreset, key: string, value: string) => {
    const nextVars = { ...varValues, [key]: value };
    setVarValues(nextVars);
    const prevSubstituted = substitutePresetVars(preset.apiBaseUrl, varValues);
    const nextSubstituted = substitutePresetVars(preset.apiBaseUrl, nextVars);
    setEditingProvider((prev) => {
      if (typeof prev.apiBaseUrl !== 'object' || prev.apiBaseUrl === null) return prev;
      const currentMap = prev.apiBaseUrl as Record<string, string>;
      const updated: Record<string, string> = { ...currentMap };
      for (const [apiType, nextUrl] of Object.entries(nextSubstituted)) {
        const current = currentMap[apiType];
        // Only rewrite untouched entries: a value the operator hand-edited
        // (no placeholder left and different from our last substitution) wins.
        if (current === undefined) {
          updated[apiType] = nextUrl;
        } else if (current.includes('{') || current === prevSubstituted[apiType]) {
          updated[apiType] = nextUrl;
        }
      }
      return { ...prev, apiBaseUrl: updated };
    });
  };

  const draftMap =
    typeof editingProvider.apiBaseUrl === 'object' && editingProvider.apiBaseUrl !== null
      ? (editingProvider.apiBaseUrl as Record<string, string>)
      : {};
  const unresolvedVars = findUnresolvedPresetVars(draftMap);

  // Editing keeps the picker collapsed until asked, so an operator does not
  // accidentally overwrite a working provider while browsing the form. OAuth
  // providers are blocked entirely: presets are API-key configurations and
  // applying one would replace the OAuth auth mode. Returning null keeps this
  // component mounted (selection state survives mode toggles) while the
  // external Apply Preset action controls visibility.
  if (isEditing && (!isRevealed || isOAuthMode)) {
    return null;
  }

  return (
    <div className="border-border-glass flex flex-col gap-2 border-t pt-3">
      {isEditing && (
        <span className="text-text-muted text-[11px]">
          Replaces endpoints and preset settings. Keeps the provider ID, name, API key, and models.
          Review before saving.
        </span>
      )}
      <div className="flex flex-col gap-1">
        <label
          htmlFor={triggerId}
          className="font-body text-text-secondary text-[13px] font-medium"
        >
          {isEditing ? 'Apply a preset' : 'Start from a preset'}
        </label>
        <Combobox<PresetOption>
          items={groups}
          value={selectedPreset ?? custom}
          onValueChange={(option) => handleSelect(option?.id ?? '')}
          itemToStringLabel={(option) => option.name}
          itemToStringValue={(option) => option.id}
          filter={(option, query) => {
            const text = query.trim().toLowerCase();
            if (!option.id) return !text;
            return (
              option.name.toLowerCase().includes(text) || option.id.toLowerCase().includes(text)
            );
          }}
          autoHighlight
          disabled={isLoading}
        >
          <ComboboxTrigger id={triggerId}>
            {isLoading ? 'Loading presets…' : (selectedPreset?.name ?? customLabel)}
          </ComboboxTrigger>
          <ComboboxContent>
            <ComboboxInput aria-label="Search presets" placeholder="Search presets…" />
            <ComboboxEmpty>No presets found.</ComboboxEmpty>
            <ComboboxList>
              {(group: (typeof groups)[number]) => (
                <ComboboxGroup key={group.id} items={group.items}>
                  {group.label && <ComboboxLabel>{group.label}</ComboboxLabel>}
                  <ComboboxCollection>
                    {(option: PresetOption) => (
                      <ComboboxItem key={option.id} value={option}>
                        {option.name}
                      </ComboboxItem>
                    )}
                  </ComboboxCollection>
                </ComboboxGroup>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        {loadError && (
          <div className="text-text-secondary text-[11px]" style={{ fontStyle: 'italic' }}>
            Couldn&apos;t load provider presets ({loadError}). You can still configure a provider
            manually below.
          </div>
        )}
      </div>

      {selectedPreset && (
        <div className="text-text-secondary flex flex-col gap-2 text-[11px] leading-relaxed">
          {selectedPreset.description && <div>{selectedPreset.description}</div>}

          {selectedPreset.experimentalApis.length > 0 && (
            <div className="bg-warning/10 border-warning/30 flex items-start gap-2 rounded-sm border px-2 py-1.5">
              <AlertTriangle size={14} className="text-warning mt-0.5 shrink-0" />
              <span className="text-warning">
                Unverified endpoints, confirm before relying on them:{' '}
                <span style={{ fontWeight: 600 }}>
                  {selectedPreset.experimentalApis.join(', ')}
                </span>
              </span>
            </div>
          )}

          {selectedPreset.templateVars.length > 0 && (
            <div className="flex flex-col gap-1">
              {selectedPreset.templateVars.map((variable) => (
                <div key={variable.key} className="flex flex-col gap-1">
                  <label className="font-body text-text-secondary text-[12px] font-medium">
                    {variable.label}
                  </label>
                  <input
                    className={INPUT_CLASS}
                    placeholder={variable.placeholder ?? variable.key}
                    value={varValues[variable.key] ?? ''}
                    onChange={(e) => handleVarChange(selectedPreset, variable.key, e.target.value)}
                  />
                </div>
              ))}
            </div>
          )}

          {unresolvedVars.length > 0 && (
            <div className="bg-warning/10 border-warning/30 flex items-start gap-2 rounded-sm border px-2 py-1.5">
              <AlertTriangle size={14} className="text-warning mt-0.5 shrink-0" />
              <span className="text-warning">
                Unfilled template values ({unresolvedVars.join(', ')}) — fill them in above or edit
                the URLs directly. Saving is blocked until they are resolved.
              </span>
            </div>
          )}

          {selectedPreset.notes && (
            <div style={{ fontStyle: 'italic' }}>{selectedPreset.notes}</div>
          )}

          <div className="text-text-secondary text-[11px]">
            Pre-fills {Object.keys(selectedPreset.apiBaseUrl).join(', ')} endpoints.{' '}
            {selectedPreset.piAiProvider ? (
              <>
                Uses the pi-ai <code className="text-primary">{selectedPreset.piAiProvider}</code>{' '}
                catalog
                {selectedPreset.piAiQuirks ? ' with inline quirks layered on top' : ''}; auto-compat
                requires a matching model ID.
              </>
            ) : selectedPreset.piAiQuirks ? (
              <>
                Uses inline pi-ai-style quirks
                {selectedPreset.autoCompat ? '.' : ' (auto-compat is off).'}
              </>
            ) : (
              <>No automatic quirk handling.</>
            )}{' '}
            Add your API key.
            {selectedPreset.docsUrl && (
              <>
                {' '}
                <a
                  href={selectedPreset.docsUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary inline-flex items-center gap-1"
                >
                  Provider docs <ExternalLink size={12} />
                </a>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
