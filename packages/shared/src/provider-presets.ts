import { z } from 'zod';

import {
  type ProviderCacheKeyInjection,
  ProviderCacheKeyInjectionSchema,
  type ResponsesExtension,
  ResponsesExtensionSchema,
} from './provider';

/**
 * Pre-configured provider presets for the Add Provider flow.
 *
 * Each preset pre-fills the endpoint map and optionally selects a pi-ai
 * builtin and/or explicit quirks overlays. Auto-compat is opt-in for either source;
 * presets without a source leave request payloads unchanged.
 * Endpoint research lives with the project history; per-preset `notes`
 * capture only what an operator needs at setup time.
 *
 * URL convention: values are the base to store in `apiBaseUrl[type]` —
 * Plexus appends the per-type suffix (`/chat/completions`, `/messages`,
 * `/responses`, ...). Anthropic-compatible bases therefore include the
 * `/v1` segment (e.g. `.../anthropic/v1`), unlike SDK base URLs.
 */

/** Matches `{key}` template placeholders in endpoint URLs. */
const PLACEHOLDER_PATTERN = /\{([^{}]+)\}/g;

/**
 * https URLs, tolerating `{key}` template placeholders (validated
 * separately). Plain http is rejected: these endpoints receive operator API
 * keys, so presets must not suggest cleartext hosts.
 */
function isPresetUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const deTemplated = value.replace(PLACEHOLDER_PATTERN, 'x');
  return /^https:\/\//i.test(deTemplated);
}

const PresetTemplateVarSchema = z.object({
  /** Placeholder key, substituted as `{key}` wherever it appears in a URL. */
  key: z
    .string()
    .trim()
    .min(1)
    .refine((key) => !Object.hasOwn(Object.prototype, key), {
      message: 'templateVar key must not shadow an Object.prototype member',
    }),
  /** Label shown next to the setup-time input for this value. */
  label: z.string().trim().min(1),
  placeholder: z.string().optional(),
});

const ThinkingLevelMapSchema = z
  .object({
    off: z.string().nullable().optional(),
    minimal: z.string().nullable().optional(),
    low: z.string().nullable().optional(),
    medium: z.string().nullable().optional(),
    high: z.string().nullable().optional(),
    xhigh: z.string().nullable().optional(),
    max: z.string().nullable().optional(),
  })
  .strict();

const PiAiCompatSchema = z
  .object({
    thinkingFormat: z
      .enum([
        'zai',
        'qwen',
        'qwen-chat-template',
        'deepseek',
        'openrouter',
        'ant-ling',
        'together',
        'string-thinking',
      ])
      .optional(),
    supportsTemperature: z.boolean().optional(),
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
    forceAdaptiveThinking: z.boolean().optional(),
    supportsReasoningEffort: z.boolean().optional(),
    /**
     * `false` removes `strict` from Chat Completions function tools, for
     * endpoints that reject schemas under strict validation.
     */
    supportsStrictMode: z.boolean().optional(),
    /**
     * The endpoint rejects a replayed history when any assistant message
     * lacks `reasoning_content` (DeepSeek thinking mode, Kimi K3, MiMo).
     * Auto-compat then fills `reasoning_content: ""` on assistant turns that
     * recorded no reasoning. Catalog (pi-ai) models declare this themselves;
     * inline quirks only need it for uncatalogued models.
     */
    requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
    /**
     * Send prior assistant turns' `reasoning_content` back verbatim. OMP
     * defaults this off for remote base URLs, which breaks prefix-cache reuse on
     * llama.cpp-style engines (Strata, vLLM, LM Studio, Ollama) served remotely.
     */
    replayReasoningContent: z.boolean().optional(),
    /** Qwen chat templates render `<think>` for older turns (pairs with replay). */
    qwenPreserveThinking: z.boolean().optional(),
    /** OMP: assistant tool-call turns must include non-empty text content. */
    requiresAssistantContentForToolCalls: z.boolean().optional(),
    /** OMP: allow a synthetic placeholder when a tool-call turn lacks reasoning. */
    allowsSyntheticReasoningContentForToolCalls: z.boolean().optional(),
    /** OMP: placeholder value used when synthetic reasoning content is allowed. */
    syntheticReasoningContentFallback: z.string().optional(),
    /** OMP: assistant tool-call turns must round-trip the reasoning field. */
    requiresReasoningContentForToolCalls: z.boolean().optional(),
    /** OMP: every assistant turn must round-trip the reasoning field. */
    requiresReasoningContentForAllAssistantTurns: z.boolean().optional(),
    /** OMP: strip native reasoning items from replayed Responses history. */
    filterReasoningHistory: z.boolean().optional(),
    /** OMP: assistant field carrying chain-of-thought. */
    reasoningContentField: z.enum(['reasoning_content', 'reasoning', 'reasoning_text']).optional(),
    /**
     * Wire shape used to project a canonical service tier onto this API:
     * `service-tier` writes the provider's `service_tier` body field (OpenAI,
     * OpenRouter); `anthropic-speed` writes `speed` plus the
     * `fast-mode-2026-02-01` beta header. When omitted, the wire shape is
     * inferred from the resolved API where supported.
     */
    serviceTierFormat: z.enum(['service-tier', 'anthropic-speed']).optional(),
  })
  .strict();

/**
 * Canonical service-tier capability map. Keys are Plexus's canonical tiers;
 * values are the provider-native string to write, or `null` when this model
 * does not support that tier (callers fall back to a nearest supported tier).
 * An absent key means unknown and is treated the same as `null`.
 */
const ServiceTierMapSchema = z
  .object({
    auto: z.string().nullable().optional(),
    standard: z.string().nullable().optional(),
    flex: z.string().nullable().optional(),
    priority: z.string().nullable().optional(),
    ultrafast: z.string().nullable().optional(),
  })
  .strict();

const PiAiQuirkTraitsSchema = z
  .object({
    reasoning: z.boolean().optional(),
    thinkingLevelMap: ThinkingLevelMapSchema.optional(),
    serviceTierMap: ServiceTierMapSchema.optional(),
    maxTokens: z.number().int().positive().optional(),
    compat: PiAiCompatSchema.optional(),
  })
  .strict();

const PiAiQuirkTargetSchema = <
  T extends
    'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai',
>(
  api: T
) =>
  PiAiQuirkTraitsSchema.extend({
    api: z.literal(api),
    models: z.record(z.string().min(1), PiAiQuirkTraitsSchema).optional(),
  });

/** Only protocols for which dispatch has explicit quirk projections. */
export const PiAiQuirksSchema = z
  .object({
    chat: PiAiQuirkTargetSchema('openai-completions').optional(),
    completions: PiAiQuirkTargetSchema('openai-completions').optional(),
    messages: PiAiQuirkTargetSchema('anthropic-messages').optional(),
    responses: PiAiQuirkTargetSchema('openai-responses').optional(),
    gemini: PiAiQuirkTargetSchema('google-generative-ai').optional(),
  })
  .strict()
  .refine((quirks) => Object.keys(quirks).length > 0, {
    message: 'piAiQuirks must define at least one target API',
  })
  .superRefine((quirks, ctx) => {
    // A `thinkingLevelMap` may be declared without `reasoning: true`: as an
    // overlay it inherits the builtin model's reasoning capability, which the
    // runtime resolves. Only an EXPLICIT `reasoning: false` alongside a map is
    // contradictory (this holds for inline-only quirks too, which never assume
    // reasoning from a map alone).
    for (const [target, definition] of Object.entries(quirks)) {
      if (!definition) continue;
      if (definition.thinkingLevelMap && definition.reasoning === false) {
        ctx.addIssue({
          code: 'custom',
          path: [target, 'thinkingLevelMap'],
          message: 'thinkingLevelMap cannot accompany reasoning: false on this target',
        });
      }
      for (const [modelId, model] of Object.entries(definition.models ?? {})) {
        if (model.thinkingLevelMap && (model.reasoning ?? definition.reasoning) === false) {
          ctx.addIssue({
            code: 'custom',
            path: [target, 'models', modelId, 'thinkingLevelMap'],
            message: 'thinkingLevelMap cannot accompany reasoning: false for this model',
          });
        }
      }
    }
  });

export type PiAiQuirks = z.infer<typeof PiAiQuirksSchema>;

export const ProviderPresetSchema = z
  .object({
    /** Stable preset key, e.g. `openai`, `moonshot-cn`. */
    id: z.string().trim().min(1),
    /** Display label for the preset picker. */
    name: z.string().trim().min(1),
    common: z.boolean().optional(),
    description: z.string().optional(),
    docsUrl: z
      .string()
      .url()
      .refine((value) => /^https:\/\//i.test(value), {
        message: 'docsUrl must be an https URL',
      })
      .optional(),
    /** Pre-filled provider id / display name (only applied to empty fields). */
    suggestedProviderId: z.string().trim().min(1),
    suggestedName: z.string().trim().min(1),
    /** Endpoint map applied verbatim to the provider draft's `apiBaseUrl`. */
    apiBaseUrl: z.record(
      z.string(),
      z.string().trim().min(1).refine(isPresetUrl, { message: 'endpoint must be an http(s) URL' })
    ),
    /** Subset of `apiBaseUrl` keys that are documented but not yet probed live. */
    experimentalApis: z.array(z.string().trim().min(1)).default([]),
    /** Setup-time values embedded as `{key}` placeholders in the URLs. */
    templateVars: z.array(PresetTemplateVarSchema).default([]),
    /** pi-ai builtin provider id used for catalog lookups and compat mapping. */
    piAiProvider: z.string().trim().min(1).optional(),
    /** Explicit quirks, keyed by configured target API type and upstream model ID. */
    piAiQuirks: PiAiQuirksSchema.optional(),
    autoCompat: z.boolean().default(false),
    /** Cache/session key injection destination applied to the provider draft. */
    cacheKeyInjection: ProviderCacheKeyInjectionSchema.optional(),
    /** Messages requests also send the key as `Authorization: Bearer`. */
    messagesBearerAuth: z.boolean().optional(),
    /** Responses API extensions the provider accepts verbatim. */
    responsesExtensions: z.array(ResponsesExtensionSchema).optional(),
    /** Operator-facing caveats shown in the picker (auth quirks, docs gaps). */
    notes: z.string().optional(),
  })
  .refine((preset) => !preset.autoCompat || !!(preset.piAiProvider || preset.piAiQuirks), {
    message: 'autoCompat requires piAiProvider or piAiQuirks',
  })
  .refine(
    (preset) =>
      !preset.piAiQuirks ||
      Object.keys(preset.piAiQuirks).every((api) => Object.hasOwn(preset.apiBaseUrl, api)),
    { message: 'piAiQuirks targets must be present in apiBaseUrl' }
  )
  .refine((preset) => Object.keys(preset.apiBaseUrl).length > 0, {
    message: 'preset must define at least one endpoint',
  })
  .refine(
    (preset) => preset.experimentalApis.every((api) => Object.hasOwn(preset.apiBaseUrl, api)),
    {
      message: 'experimentalApis must be a subset of apiBaseUrl keys',
    }
  )
  .refine(
    (preset) =>
      preset.templateVars.every((variable) =>
        Object.values(preset.apiBaseUrl).some((url) => url.includes(`{${variable.key}}`))
      ),
    { message: 'every templateVar key must appear as {key} in at least one URL' }
  )
  .refine(
    (preset) => {
      const declared = new Set(preset.templateVars.map((variable) => variable.key));
      return Object.values(preset.apiBaseUrl).every((url) =>
        [...url.matchAll(PLACEHOLDER_PATTERN)].every(
          ([, key]) => key !== undefined && declared.has(key)
        )
      );
    },
    { message: 'every {placeholder} in apiBaseUrl must be declared in templateVars' }
  );

export type ProviderPresetTemplateVar = z.infer<typeof PresetTemplateVarSchema>;
export type ProviderPreset = z.infer<typeof ProviderPresetSchema>;

export function findProviderPreset(
  presets: ProviderPreset[],
  id: string
): ProviderPreset | undefined {
  return presets.find((preset) => preset.id === id);
}

/**
 * Substitute `{key}` template placeholders in an endpoint map. Values without
 * a matching entry are left intact so partially-filled drafts keep visible
 * placeholders instead of silently producing broken URLs.
 */
export function substitutePresetVars(
  urls: Record<string, string>,
  values: Record<string, string>
): Record<string, string> {
  const substituted: Record<string, string> = {};
  for (const [apiType, url] of Object.entries(urls)) {
    substituted[apiType] = url.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
      const raw = Object.hasOwn(values, key) ? values[key] : undefined;
      const value = typeof raw === 'string' ? raw.trim() : '';
      return value ? value : match;
    });
  }
  return substituted;
}

/**
 * Lists the `{placeholders}` still present in an endpoint map — used to warn
 * in the picker and to block saves until template values are filled in.
 */
export function findUnresolvedPresetVars(urls: Record<string, string>): string[] {
  const found = new Set<string>();
  for (const url of Object.values(urls)) {
    if (typeof url !== 'string') continue;
    for (const [, key] of url.matchAll(PLACEHOLDER_PATTERN)) {
      if (key !== undefined) found.add(key);
    }
  }
  return [...found];
}

/** Minimal structural draft a preset can be applied to (the frontend Provider satisfies this). */
export interface ProviderPresetDraft {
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

/** Options controlling how a preset apply treats a draft's identity. */
export interface ApplyProviderPresetOptions {
  /**
   * Keep the draft's `id` and `name` verbatim. Used when applying to an
   * existing provider, whose identity is authoritative even when it happens
   * to equal a preset's suggested id (which a normal switch would treat as
   * auto-filled and overwrite).
   */
  preserveIdentity?: boolean;
}

/**
 * Apply endpoints, quirk sources and auto-compat to a provider draft. A preset
 * may declare a pi-ai builtin provider, inline quirks, or both (quirks overlay
 * the builtin); sources the preset does not declare are cleared. id/name
 * suggestions only replace blank or previously suggested fields, and
 * OAuth-mode leftovers are cleared. Callers applying to an existing provider
 * pass `preserveIdentity` so that provider's id and name survive a preset
 * switch. AI API (aiapi.network) starts without the draft's key unless the
 * draft already points to it, so another service's key is not sent there.
 */
export function applyProviderPreset<T extends ProviderPresetDraft>(
  draft: T,
  preset: ProviderPreset,
  varValues: Record<string, string> = {},
  previousPreset?: ProviderPreset,
  options: ApplyProviderPresetOptions = {}
): T {
  const idIsAutoFilled =
    !options.preserveIdentity &&
    (!draft.id.trim() || draft.id === previousPreset?.suggestedProviderId);
  const nameIsAutoFilled =
    !options.preserveIdentity &&
    (!draft.name.trim() || draft.name === previousPreset?.suggestedName);
  const draftUrls =
    typeof draft.apiBaseUrl === 'string'
      ? [draft.apiBaseUrl]
      : Object.values(draft.apiBaseUrl ?? {});
  const keyIsForeign =
    preset.id === 'aiapi-network' &&
    !(draftUrls.length && draftUrls.every((url) => url.startsWith('https://api.aiapi.network/')));
  return {
    ...draft,
    id: idIsAutoFilled ? preset.suggestedProviderId : draft.id,
    name: nameIsAutoFilled ? preset.suggestedName : draft.name,
    apiBaseUrl: substitutePresetVars({ ...preset.apiBaseUrl }, varValues),
    apiKey: draft.apiKey === 'oauth' || keyIsForeign ? '' : draft.apiKey,
    oauthProvider: '',
    type: Object.keys(preset.apiBaseUrl),
    pi_ai_provider: preset.piAiProvider,
    pi_ai_quirks: preset.piAiQuirks ? structuredClone(preset.piAiQuirks) : undefined,
    auto_compat: preset.autoCompat,
    cacheKeyInjection: preset.cacheKeyInjection,
    messagesBearerAuth: preset.messagesBearerAuth === true,
    responsesExtensions: preset.responsesExtensions ? [...preset.responsesExtensions] : undefined,
  };
}
