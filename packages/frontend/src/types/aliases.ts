import type { CompactionSettings } from './settings';

export interface Model {
  id: string;
  name: string;
  providerId: string;
  pricingSource?: string;
  type?: 'text' | 'embeddings' | 'transcriptions' | 'speech' | 'image' | 'video' | 'decisions';
}

// ─── Alias advanced behaviors ────────────────────────────────
// Mirror of the backend ModelBehaviorSchema discriminated union.
// Add new variants here as new behavior types are introduced in config.ts.

export interface StripAdaptiveThinkingBehavior {
  type: 'strip_adaptive_thinking';
  enabled: boolean;
}

/**
 * Fills `cache_control` breakpoints into requests translated to the Messages
 * API. Auto-enabled for aliases dispatching to Anthropic's own API, so an
 * absent entry means "default"; `enabled: false` opts out.
 */
export interface InjectCacheControlBehavior {
  type: 'inject_cache_control';
  enabled: boolean;
  tools?: boolean;
  system?: boolean;
  masked_system?: boolean;
  message_breakpoints?: number;
  ttl?: '5m' | '1h';
}

export type AliasBehavior = StripAdaptiveThinkingBehavior | InjectCacheControlBehavior; // | NextBehavior | ...

export type CatalogMetadataSource = 'openrouter' | 'models.dev' | 'catwalk';
export type MetadataSource = CatalogMetadataSource | 'auto' | 'disabled' | 'custom';

export interface MetadataPricingTier {
  input_tokens_above: number;
  prompt?: string;
  completion?: string;
  input_cache_read?: string;
  input_cache_write?: string;
}

export interface MetadataOverrides {
  name?: string;
  short_name?: string;
  description?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
    tiers?: MetadataPricingTier[];
  };
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
  };
  supported_parameters?: string[];
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
}

/** OpenRouter image capability descriptor for one unified request field. */
export type ImageParameterDescriptor =
  | { type: 'enum'; values: string[] }
  | { type: 'range'; min: number; max: number }
  | { type: 'boolean' };

export interface NormalizedImageMetadata {
  supported_parameters?: Record<string, ImageParameterDescriptor>;
  supports_streaming?: boolean;
}

export interface NormalizedVideoMetadata {
  supported_durations?: number[];
  supported_resolutions?: string[];
  supported_aspect_ratios?: string[];
  supported_sizes?: string[];
  supported_frame_images?: string[];
  generate_audio?: boolean | null;
  seed?: boolean | null;
}

/**
 * Mirror of the backend `NormalizedModelMetadata` shape. Returned by
 * `GET /v1/metadata/lookup` and used to pre-fill the override form.
 */
export interface NormalizedModelMetadata {
  id: string;
  name: string;
  short_name?: string;
  description?: string;
  context_length?: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
    instruct_type?: string | null;
  };
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
    tiers?: MetadataPricingTier[];
  };
  supported_parameters?: string[];
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
  image?: NormalizedImageMetadata;
  video?: NormalizedVideoMetadata;
}

export interface ModelMetadataRefreshSourceSummary {
  source: CatalogMetadataSource;
  initialized: boolean;
  count: number;
  error?: string;
}

export interface ModelMetadataRefreshResult {
  success: boolean;
  message: string;
  trigger: 'startup' | 'scheduled' | 'manual';
  refreshedAt: string;
  durationMs: number;
  intervalMinutes: number;
  hadErrors: boolean;
  sources: {
    openrouter: ModelMetadataRefreshSourceSummary;
    modelsDev: ModelMetadataRefreshSourceSummary;
    catwalk: ModelMetadataRefreshSourceSummary;
  };
}

export interface PiCatalogRefreshSummary {
  refreshed: number;
  errors: Record<string, string>;
}

export interface VersionRefreshSummary {
  previous: string;
  current: string;
  error?: string;
}

export interface CatalogRefreshAllResult {
  success: boolean;
  message: string;
  trigger: 'manual';
  refreshedAt: string;
  durationMs: number;
  hadErrors: boolean;
  metadata: ModelMetadataRefreshResult;
  piCatalog: PiCatalogRefreshSummary;
  versions: {
    codex: VersionRefreshSummary;
    claudeCode: VersionRefreshSummary;
  };
}

export interface CatalogStatusSource {
  initialized: boolean;
  count: number;
}

export interface CatalogStatus {
  intervals: {
    metadataMinutes: number;
    piCatalogMs: number;
    versionMinutes: number;
  };
  versions: {
    codex: string;
    claudeCode: string;
  };
  metadata: {
    openrouter: CatalogStatusSource;
    modelsDev: CatalogStatusSource;
    catwalk: CatalogStatusSource;
  };
  piCatalog: { modelCount: number };
}

// Discriminated union mirrors backend validation: catalog-backed sources
// must carry a non-empty source_path; 'custom' may omit it but MUST carry
// an overrides blob with a non-empty `name` (there is no catalog fallback).
export type AliasMetadata =
  | {
      source: CatalogMetadataSource;
      source_path: string;
      overrides?: MetadataOverrides;
    }
  | {
      source: 'auto';
      overrides?: MetadataOverrides;
    }
  | {
      source: 'disabled';
    }
  | {
      source: 'custom';
      source_path?: string;
      overrides: MetadataOverrides & { name: string };
    };

export interface AliasTargetGroup {
  name: string;
  selector: string;
  targets: Array<{
    provider?: string;
    model?: string;
    alias?: string;
    apiType?: string[];
    enabled?: boolean;
  }>;
}

export type PreferredApiValue = 'chat_completions' | 'messages' | 'gemini' | 'responses';

export interface Alias {
  id: string;
  aliases?: string[];
  priority?: 'selector' | 'api_match';
  type?: 'text' | 'embeddings' | 'transcriptions' | 'speech' | 'image' | 'video' | 'decisions';
  target_groups: AliasTargetGroup[];
  advanced?: AliasBehavior[];
  metadata?: AliasMetadata;
  use_image_fallthrough?: boolean;
  enforce_limits?: boolean;
  sticky_session?: boolean | 'target_group';
  synthetic_safeguard_approval?: boolean;
  /**
   * Auto-map targets: derive this alias's targets from every provider that
   * exposes the upstream model instead of listing them by hand.
   */
  auto_targets?: {
    enabled: boolean;
    model?: string;
    selector?: string;
    group_name?: string;
    providers?: string[];
    exclude_providers?: string[];
  };
  preferred_api?: Array<PreferredApiValue>;
  pi_model?: { provider: string; model_id: string };
  extraBody?: Record<string, unknown>;
  compaction?: CompactionSettings;
}

export interface ModelResolutionPreview {
  canonical_model: {
    provider?: string;
    model: string;
    basis: 'pi_model' | 'target' | 'alias';
  };
  pi_model: { provider: string; model_id: string; name: string } | null;
  metadata: {
    source: CatalogMetadataSource | 'heuristic';
    source_path?: string;
    name: string;
    short_name: string | null;
  } | null;
  preferred_api: PreferredApiValue[] | null;
}
