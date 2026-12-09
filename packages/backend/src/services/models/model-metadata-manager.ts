import type {
  MetadataOverrides,
  ModelConfig,
  ModelProviderConfig,
  ProviderConfig,
} from '../../config';
import { logger } from '../../utils/logger';
import { deriveShortName } from './short-name';

type MetadataSourceId = 'openrouter' | 'models.dev' | 'catwalk';

interface MetadataCatalogSources {
  openrouter: string;
  modelsDev: string;
  catwalk: string;
}

export interface MetadataSourceRefreshSummary {
  source: MetadataSourceId;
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
    openrouter: MetadataSourceRefreshSummary;
    modelsDev: MetadataSourceRefreshSummary;
    catwalk: MetadataSourceRefreshSummary;
  };
}

const DEFAULT_METADATA_SOURCES: MetadataCatalogSources = {
  openrouter: 'https://openrouter.ai/api/v1/models',
  modelsDev: 'https://models.dev/api.json',
  catwalk: 'https://catwalk.charm.sh/v2/providers',
};

// ─── Normalized model metadata (OpenRouter-style) ──────────────────────────
// All three sources are normalized into this shape.
/** OpenRouter image capability descriptor for one unified request field. */
export type ImageParameterDescriptor =
  | { type: 'enum'; values: string[] }
  | { type: 'range'; min: number; max: number }
  | { type: 'boolean' };

/** Image generation capabilities (OpenRouter `/images/models` catalog). */
export interface NormalizedImageMetadata {
  /** Capability descriptor per unified request field; an absent key means unsupported. */
  supported_parameters?: Record<string, ImageParameterDescriptor>;
  supports_streaming?: boolean;
}

export interface NormalizedModelMetadata {
  /** Source-native ID (for reference) */
  id: string;
  /** Human-readable display name */
  name: string;
  /** Compact display label; explicit override wins, otherwise derived from `name` */
  short_name?: string;
  /** Model description */
  description?: string;
  /** Maximum context window in tokens */
  context_length?: number;
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
    instruct_type?: string | null;
  };
  pricing?: {
    /** Cost per token (as a decimal string), e.g. "0.000003" = $3/M tokens */
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
    tiers?: Array<{
      input_tokens_above: number;
      prompt?: string;
      completion?: string;
      input_cache_read?: string;
      input_cache_write?: string;
    }>;
  };
  supported_parameters?: string[];
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
  /** Image generation capabilities (OpenRouter `/images/models` catalog). */
  image?: NormalizedImageMetadata;
  /** Video generation capabilities (OpenRouter `/videos/models` catalog). */
  video?: {
    supported_durations?: number[];
    supported_resolutions?: string[];
    supported_aspect_ratios?: string[];
    supported_sizes?: string[];
    supported_frame_images?: string[];
    generate_audio?: boolean | null;
    seed?: boolean | null;
  };
}

export interface ResolvedModelMetadata {
  metadata: NormalizedModelMetadata;
  source: MetadataSourceId | 'heuristic';
  sourcePath?: string;
}

// ─── Source-specific raw shapes ──────────────────────────

interface OpenRouterRawModel {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  architecture?: {
    modality?: string;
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
    tiers?: Array<{
      input_tokens_above: number;
      prompt?: string;
      completion?: string;
      input_cache_read?: string;
      input_cache_write?: string;
    }>;
    overrides?: Array<{
      min_prompt_tokens?: number;
      prompt?: string;
      completion?: string;
      input_cache_read?: string;
      input_cache_write?: string;
    }>;
    [key: string]:
      | string
      | Array<{
          input_tokens_above?: number;
          min_prompt_tokens?: number;
          prompt?: string;
          completion?: string;
          input_cache_read?: string;
          input_cache_write?: string;
        }>
      | undefined;
  };
  /** Chat/embeddings catalogs: parameter names. Images catalog: capability descriptors. */
  supported_parameters?: string[] | Record<string, unknown>;
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
  supported_durations?: number[];
  supported_resolutions?: string[];
  supported_aspect_ratios?: string[];
  supported_sizes?: string[];
  supported_frame_images?: string[];
  generate_audio?: boolean | null;
  seed?: boolean | null;
  supports_streaming?: boolean;
}

interface OpenRouterResponse {
  data: OpenRouterRawModel[];
}

type OpenRouterCatalogKind = 'models' | 'embeddings' | 'videos' | 'images';

interface ModelsDevModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  attachment?: boolean;
  modalities?: {
    input?: string[];
    output?: string[];
  };
  cost?: {
    input?: number; // $ per million tokens
    output?: number;
    cache_read?: number;
    cache_write?: number;
    tiers?: Array<{
      size?: number;
      tier?: {
        type?: string;
        size?: number;
      };
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
    }>;
  };
  limit?: {
    context?: number;
    output?: number;
  };
  [key: string]: unknown;
}

interface ModelsDevProvider {
  id: string;
  models?: Record<string, ModelsDevModel> | ModelsDevModel[];
  [key: string]: unknown;
}

interface CatwalkModel {
  id: string;
  name?: string;
  cost_per_1m_in?: number;
  cost_per_1m_out?: number;
  cost_per_1m_in_cached?: number;
  cost_per_1m_out_cached?: number;
  context_window?: number;
  default_max_tokens?: number;
  can_reason?: boolean;
  has_reasoning_efforts?: boolean;
  supports_attachments?: boolean;
}

interface CatwalkProvider {
  id: string;
  models?: CatwalkModel[];
}

// ─── Normalizers ───────────────────────────────────────
function positiveNumber(value?: number): number | undefined {
  return value !== undefined && value > 0 ? value : undefined;
}

function normalizeTopProvider(
  contextLength?: number,
  maxCompletionTokens?: number
): NormalizedModelMetadata['top_provider'] {
  const normalized = {
    context_length: positiveNumber(contextLength),
    max_completion_tokens: positiveNumber(maxCompletionTokens),
  };
  return normalized.context_length !== undefined || normalized.max_completion_tokens !== undefined
    ? normalized
    : undefined;
}

function inferOpenRouterArchitecture(
  raw: OpenRouterRawModel,
  kind: OpenRouterCatalogKind
): OpenRouterRawModel['architecture'] {
  if (raw.architecture) return raw.architecture;
  if (kind === 'images') {
    const descriptors = normalizeImageParameterDescriptors(raw.supported_parameters);
    const inputModalities = ['text'];
    if (descriptors?.input_references) inputModalities.push('image');
    return {
      modality: `${inputModalities.join('+')}->image`,
      input_modalities: inputModalities,
      output_modalities: ['image'],
    };
  }
  if (kind !== 'videos') return undefined;

  const inputModalities = ['text'];
  if (raw.supported_frame_images?.length) inputModalities.push('image');
  const outputModalities = ['video'];
  if (raw.generate_audio) outputModalities.push('audio');

  return {
    modality: `${inputModalities.join('+')}->${outputModalities.join('+')}`,
    input_modalities: inputModalities,
    output_modalities: outputModalities,
  };
}

/** Keeps only well-formed OpenRouter image capability descriptors (enum/range/boolean). */
function normalizeImageParameterDescriptors(
  raw: OpenRouterRawModel['supported_parameters']
): Record<string, ImageParameterDescriptor> | undefined {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') return undefined;

  const descriptors: Record<string, ImageParameterDescriptor> = {};
  for (const [field, descriptor] of Object.entries(raw)) {
    if (!descriptor || typeof descriptor !== 'object' || !('type' in descriptor)) continue;

    if (descriptor.type === 'enum' && 'values' in descriptor && Array.isArray(descriptor.values)) {
      const values = descriptor.values.filter(
        (value): value is string => typeof value === 'string' && value.length > 0
      );
      if (values.length > 0) descriptors[field] = { type: 'enum', values };
    } else if (
      descriptor.type === 'range' &&
      'min' in descriptor &&
      'max' in descriptor &&
      typeof descriptor.min === 'number' &&
      Number.isFinite(descriptor.min) &&
      typeof descriptor.max === 'number' &&
      Number.isFinite(descriptor.max)
    ) {
      descriptors[field] = { type: 'range', min: descriptor.min, max: descriptor.max };
    } else if (descriptor.type === 'boolean') {
      descriptors[field] = { type: 'boolean' };
    }
  }
  return Object.keys(descriptors).length > 0 ? descriptors : undefined;
}

/** Media catalogs enrich a base `/models` entry instead of replacing it. */
function mergeOpenRouterMedia(
  base: NormalizedModelMetadata,
  media: NormalizedModelMetadata
): NormalizedModelMetadata {
  return {
    ...base,
    // Media catalogs only fill gaps: a dual-surface model (chat + image)
    // keeps its base architecture and chat parameter list.
    ...(base.description === undefined &&
      media.description !== undefined && { description: media.description }),
    ...(base.architecture === undefined &&
      media.architecture !== undefined && { architecture: media.architecture }),
    ...(base.supported_parameters === undefined &&
      media.supported_parameters !== undefined && {
        supported_parameters: media.supported_parameters,
      }),
    ...(media.image !== undefined && { image: media.image }),
    ...(media.video !== undefined && { video: media.video }),
  };
}

function normalizeOpenRouterModel(
  raw: OpenRouterRawModel,
  kind: OpenRouterCatalogKind = 'models'
): NormalizedModelMetadata {
  const architecture = inferOpenRouterArchitecture(raw, kind);
  const imageParameters =
    kind === 'images' ? normalizeImageParameterDescriptors(raw.supported_parameters) : undefined;

  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    description: raw.description,
    context_length: positiveNumber(raw.context_length),
    architecture,
    pricing: raw.pricing
      ? {
          prompt: raw.pricing.prompt,
          completion: raw.pricing.completion,
          input_cache_read: raw.pricing.input_cache_read,
          input_cache_write: raw.pricing.input_cache_write,
          tiers:
            raw.pricing.tiers ??
            raw.pricing.overrides
              ?.filter((tier) => tier.min_prompt_tokens !== undefined)
              .map((tier) => ({
                input_tokens_above: tier.min_prompt_tokens!,
                ...(tier.prompt !== undefined && { prompt: tier.prompt }),
                ...(tier.completion !== undefined && { completion: tier.completion }),
                ...(tier.input_cache_read !== undefined && {
                  input_cache_read: tier.input_cache_read,
                }),
                ...(tier.input_cache_write !== undefined && {
                  input_cache_write: tier.input_cache_write,
                }),
              })),
        }
      : undefined,
    supported_parameters: Array.isArray(raw.supported_parameters)
      ? raw.supported_parameters
      : imageParameters
        ? Object.keys(imageParameters)
        : undefined,
    top_provider: normalizeTopProvider(
      raw.top_provider?.context_length,
      raw.top_provider?.max_completion_tokens
    ),
    ...(kind === 'images' && {
      image: {
        supported_parameters: imageParameters,
        supports_streaming: raw.supports_streaming,
      },
    }),
    ...(kind === 'videos' && {
      video: {
        supported_durations: raw.supported_durations,
        supported_resolutions: raw.supported_resolutions,
        supported_aspect_ratios: raw.supported_aspect_ratios,
        supported_sizes: raw.supported_sizes,
        supported_frame_images: raw.supported_frame_images,
        generate_audio: raw.generate_audio,
        seed: raw.seed,
      },
    }),
  };
}

function normalizeModelsDevModel(
  providerId: string,
  modelId: string,
  raw: ModelsDevModel
): NormalizedModelMetadata {
  // models.dev costs are in $/million tokens; we convert to $/token strings
  const toPerTokenString = (perMillion?: number): string | undefined => {
    if (perMillion == null) return undefined;
    return String(perMillion / 1_000_000);
  };

  // Infer supported parameters
  const params: string[] = [];
  if (raw.tool_call) params.push('tools', 'tool_choice');
  if (raw.temperature) params.push('temperature');
  if (raw.reasoning) params.push('reasoning');
  if (raw.attachment) params.push('image'); // attachment support implies image input

  const inputModalities = raw.modalities?.input;
  const outputModalities = raw.modalities?.output;

  return {
    id: `${providerId}.${modelId}`,
    name: raw.name ?? raw.id ?? modelId,
    context_length: positiveNumber(raw.limit?.context),
    architecture: {
      modality:
        inputModalities?.length || outputModalities?.length
          ? `${inputModalities?.join('+') ?? ''}->${outputModalities?.join('+') ?? ''}`
          : undefined,
      input_modalities: inputModalities,
      output_modalities: outputModalities,
    },
    pricing:
      raw.cost?.input != null || raw.cost?.output != null
        ? {
            prompt: toPerTokenString(raw.cost?.input),
            completion: toPerTokenString(raw.cost?.output),
            input_cache_read: toPerTokenString(raw.cost?.cache_read),
            input_cache_write: toPerTokenString(raw.cost?.cache_write),
            ...(raw.cost?.tiers && {
              tiers: raw.cost.tiers.flatMap((tier) => {
                const input_tokens_above = tier.tier?.size ?? tier.size;
                if (input_tokens_above === undefined) return [];
                return [
                  {
                    input_tokens_above,
                    ...(tier.input != null && { prompt: toPerTokenString(tier.input) }),
                    ...(tier.output != null && { completion: toPerTokenString(tier.output) }),
                    ...(tier.cache_read != null && {
                      input_cache_read: toPerTokenString(tier.cache_read),
                    }),
                    ...(tier.cache_write != null && {
                      input_cache_write: toPerTokenString(tier.cache_write),
                    }),
                  },
                ];
              }),
            }),
          }
        : undefined,
    supported_parameters: params.length > 0 ? params : undefined,
    top_provider: normalizeTopProvider(raw.limit?.context, raw.limit?.output),
  };
}

function normalizeCatwalkModel(providerId: string, raw: CatwalkModel): NormalizedModelMetadata {
  const toPerTokenString = (perMillion?: number): string | undefined => {
    if (perMillion == null) return undefined;
    return String(perMillion / 1_000_000);
  };

  const params: string[] = ['temperature', 'max_tokens'];
  if (raw.can_reason) params.push('reasoning');
  if (raw.supports_attachments) params.push('image');

  const inputModalities = ['text'];
  if (raw.supports_attachments) inputModalities.push('image');
  const outputModalities = ['text'];

  return {
    id: `${providerId}.${raw.id}`,
    name: raw.name ?? raw.id,
    context_length: positiveNumber(raw.context_window),
    architecture: {
      modality: `${inputModalities.join('+')}->${outputModalities.join('+')}`,
      input_modalities: inputModalities,
      output_modalities: outputModalities,
    },
    pricing:
      raw.cost_per_1m_in != null || raw.cost_per_1m_out != null
        ? {
            prompt: toPerTokenString(raw.cost_per_1m_in),
            completion: toPerTokenString(raw.cost_per_1m_out),
            input_cache_read: toPerTokenString(raw.cost_per_1m_in_cached),
          }
        : undefined,
    supported_parameters: params,
    top_provider: normalizeTopProvider(raw.context_window, raw.default_max_tokens),
  };
}

// ─── ModelMetadataManager ───────────────────────────

export class ModelMetadataManager {
  private static instance: ModelMetadataManager;

  // Each map is keyed by the source-native path:
  //   openrouter:  "openai/gpt-4.1-nano"
  //   models.dev:  "anthropic.claude-3-5-haiku-20241022"
  //   catwalk:     "anthropic.claude-3-5-haiku-20241022"
  private openrouterMap: Map<string, NormalizedModelMetadata> = new Map();
  private modelsDevMap: Map<string, NormalizedModelMetadata> = new Map();
  private catwalkMap: Map<string, NormalizedModelMetadata> = new Map();

  private initializedSources: Set<MetadataSourceId> = new Set();
  private sourceConfig: MetadataCatalogSources = { ...DEFAULT_METADATA_SOURCES };
  private autoRefreshIntervalMinutes = 60;
  private autoRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightRefresh: Promise<ModelMetadataRefreshResult> | null = null;
  private fetchCache = new Map<string, { etag: string; data: unknown }>();

  private constructor() {}

  public static getInstance(): ModelMetadataManager {
    if (!ModelMetadataManager.instance) {
      ModelMetadataManager.instance = new ModelMetadataManager();
    }
    return ModelMetadataManager.instance;
  }

  /** Reset the singleton (used in tests) */
  public static resetForTesting(): void {
    ModelMetadataManager.instance?.stopAutoRefresh();
    ModelMetadataManager.instance = new ModelMetadataManager();
  }

  /**
   * Load all three metadata sources. Each source is loaded independently;
   * failure of one does not prevent the others from loading.
   */
  public async loadAll(sources?: Partial<MetadataCatalogSources>): Promise<void> {
    await this.refreshAll(sources, 'manual');
  }

  public async refreshAll(
    sources?: Partial<MetadataCatalogSources>,
    trigger: 'startup' | 'scheduled' | 'manual' = 'manual'
  ): Promise<ModelMetadataRefreshResult> {
    if (sources) {
      this.sourceConfig = {
        ...this.sourceConfig,
        ...sources,
      };
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    this.inFlightRefresh = (async () => {
      const startedAt = Date.now();
      const refreshedAt = new Date(startedAt).toISOString();
      const [openrouter, modelsDev, catwalk] = await Promise.all([
        this.loadOpenRouter(this.sourceConfig.openrouter),
        this.loadModelsDev(this.sourceConfig.modelsDev),
        this.loadCatwalk(this.sourceConfig.catwalk),
      ]);

      const hadErrors = [openrouter, modelsDev, catwalk].some((source) => !!source.error);
      const durationMs = Date.now() - startedAt;
      const result: ModelMetadataRefreshResult = {
        success: !hadErrors,
        message: hadErrors
          ? 'Model metadata refresh completed with errors'
          : 'Model metadata refresh completed successfully',
        trigger,
        refreshedAt,
        durationMs,
        intervalMinutes: this.autoRefreshIntervalMinutes,
        hadErrors,
        sources: {
          openrouter,
          modelsDev,
          catwalk,
        },
      };

      if (hadErrors) {
        logger.warn(`Model metadata refresh (${trigger}) completed with errors`, result);
      } else {
        logger.info(`Model metadata refresh (${trigger}) completed in ${durationMs}ms`);
      }

      return result;
    })().finally(() => {
      this.inFlightRefresh = null;
    });

    return this.inFlightRefresh;
  }

  public startAutoRefresh(intervalMinutes = 60, sources?: Partial<MetadataCatalogSources>): void {
    if (sources) {
      this.sourceConfig = {
        ...this.sourceConfig,
        ...sources,
      };
    }

    this.stopAutoRefresh();
    this.autoRefreshIntervalMinutes = Math.max(1, intervalMinutes);
    this.autoRefreshTimer = setInterval(
      () => {
        this.refreshAll(undefined, 'scheduled').catch((error) => {
          logger.error('Scheduled model metadata refresh failed', error);
        });
      },
      this.autoRefreshIntervalMinutes * 60 * 1000
    );

    logger.info(
      `Scheduled model metadata auto-refresh every ${this.autoRefreshIntervalMinutes} minutes`
    );
  }

  public stopAutoRefresh(): void {
    if (this.autoRefreshTimer) {
      clearInterval(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
    }
  }

  /** Current auto-refresh cadence in minutes (default 60). */
  public getAutoRefreshIntervalMinutes(): number {
    return this.autoRefreshIntervalMinutes;
  }

  // ─── Loaders ────────────────────────────────────

  private async loadOpenRouter(source: string): Promise<MetadataSourceRefreshSummary> {
    try {
      logger.debug(`Loading OpenRouter metadata from ${source}`);
      const nextMap: Map<string, NormalizedModelMetadata> = new Map();

      const loadCatalog = async (
        catalogSource: string,
        kind: OpenRouterCatalogKind
      ): Promise<void> => {
        const raw = await this.fetchOrReadJson<OpenRouterResponse>(catalogSource);
        if (!raw || !Array.isArray(raw.data)) {
          logger.warn(`Invalid OpenRouter ${kind} response format`);
          return;
        }
        for (const model of raw.data) {
          if (model.id) {
            const normalized = normalizeOpenRouterModel(model, kind);
            const existing = nextMap.get(model.id);
            nextMap.set(
              model.id,
              existing ? mergeOpenRouterMedia(existing, normalized) : normalized
            );
          }
        }
      };

      await loadCatalog(source, 'models');

      for (const auxiliary of this.getOpenRouterAuxiliarySources(source)) {
        try {
          await loadCatalog(auxiliary.source, auxiliary.kind);
        } catch (error) {
          logger.warn(`Failed to load OpenRouter ${auxiliary.kind} metadata`, error);
        }
      }

      if (nextMap.size === 0) {
        logger.warn('Invalid OpenRouter response format');
        return this.toSourceSummary(
          'openrouter',
          this.openrouterMap,
          'Invalid OpenRouter response format'
        );
      }

      this.openrouterMap = nextMap;
      this.initializedSources.add('openrouter');
      logger.debug(`Loaded ${this.openrouterMap.size} OpenRouter models`);
      return this.toSourceSummary('openrouter', this.openrouterMap);
    } catch (error) {
      logger.error('Failed to load OpenRouter metadata', error);
      return this.toSourceSummary(
        'openrouter',
        this.openrouterMap,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  private async loadModelsDev(source: string): Promise<MetadataSourceRefreshSummary> {
    try {
      logger.debug(`Loading models.dev metadata from ${source}`);
      const raw = await this.fetchOrReadJson<Record<string, ModelsDevProvider>>(source);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        logger.warn('Invalid models.dev response format');
        return this.toSourceSummary(
          'models.dev',
          this.modelsDevMap,
          'Invalid models.dev response format'
        );
      }

      const nextMap: Map<string, NormalizedModelMetadata> = new Map();
      for (const [providerId, provider] of Object.entries(raw)) {
        const models = provider?.models;
        if (!models) continue;

        if (Array.isArray(models)) {
          for (const model of models) {
            if (model?.id) {
              const key = `${providerId}.${model.id}`;
              nextMap.set(key, normalizeModelsDevModel(providerId, model.id, model));
            }
          }
        } else if (typeof models === 'object') {
          for (const [modelId, model] of Object.entries(models)) {
            if (model) {
              const key = `${providerId}.${modelId}`;
              nextMap.set(key, normalizeModelsDevModel(providerId, modelId, model));
            }
          }
        }
      }

      if (nextMap.size === 0) {
        logger.warn('Invalid models.dev response format');
        return this.toSourceSummary(
          'models.dev',
          this.modelsDevMap,
          'Invalid models.dev response format'
        );
      }

      this.modelsDevMap = nextMap;
      this.initializedSources.add('models.dev');
      logger.debug(`Loaded ${this.modelsDevMap.size} models.dev models`);
      return this.toSourceSummary('models.dev', this.modelsDevMap);
    } catch (error) {
      logger.error('Failed to load models.dev metadata', error);
      return this.toSourceSummary(
        'models.dev',
        this.modelsDevMap,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  private async loadCatwalk(source: string): Promise<MetadataSourceRefreshSummary> {
    try {
      logger.debug(`Loading Catwalk metadata from ${source}`);
      const raw = await this.fetchOrReadJson<CatwalkProvider[]>(source);
      if (!raw || !Array.isArray(raw)) {
        logger.warn('Invalid Catwalk response format');
        return this.toSourceSummary('catwalk', this.catwalkMap, 'Invalid Catwalk response format');
      }

      const nextMap: Map<string, NormalizedModelMetadata> = new Map();
      for (const provider of raw) {
        if (!provider?.id || !Array.isArray(provider.models)) continue;
        for (const model of provider.models) {
          if (model?.id) {
            const key = `${provider.id}.${model.id}`;
            nextMap.set(key, normalizeCatwalkModel(provider.id, model));
          }
        }
      }

      if (nextMap.size === 0) {
        logger.warn('Invalid Catwalk response format');
        return this.toSourceSummary('catwalk', this.catwalkMap, 'Invalid Catwalk response format');
      }

      this.catwalkMap = nextMap;
      this.initializedSources.add('catwalk');
      logger.debug(`Loaded ${this.catwalkMap.size} Catwalk models`);
      return this.toSourceSummary('catwalk', this.catwalkMap);
    } catch (error) {
      logger.error('Failed to load Catwalk metadata', error);
      return this.toSourceSummary(
        'catwalk',
        this.catwalkMap,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  // ─── Helpers ─────────────────────────────────────────

  private getOpenRouterAuxiliarySources(
    source: string
  ): Array<{ source: string; kind: Exclude<OpenRouterCatalogKind, 'models'> }> {
    if (!source.startsWith('http://') && !source.startsWith('https://')) return [];

    const url = new URL(source);
    if (!url.pathname.endsWith('/models')) return [];

    const embeddings = new URL(url);
    embeddings.pathname = url.pathname.replace(/\/models$/, '/embeddings/models');

    const videos = new URL(url);
    videos.pathname = url.pathname.replace(/\/models$/, '/videos/models');

    const images = new URL(url);
    images.pathname = url.pathname.replace(/\/models$/, '/images/models');

    return [
      { source: embeddings.toString(), kind: 'embeddings' },
      { source: videos.toString(), kind: 'videos' },
      { source: images.toString(), kind: 'images' },
    ];
  }

  private async fetchOrReadJson<T>(source: string): Promise<T> {
    if (source.startsWith('http://') || source.startsWith('https://')) {
      const headers: Record<string, string> = {};
      const cached = this.fetchCache.get(source);
      if (cached) {
        headers['If-None-Match'] = cached.etag;
      }

      const response = await fetch(source, { headers });

      if (response.status === 304 && cached) {
        logger.debug(`Metadata source ${source} unchanged (304 Not Modified)`);
        return cached.data as T;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();
      const etag = response.headers.get('etag');
      if (etag) {
        this.fetchCache.set(source, { etag, data });
      }

      return data as T;
    }
    // Local file path (for testing)
    const file = Bun.file(source);
    if (!(await file.exists())) {
      throw new Error(`File not found: ${source}`);
    }
    return file.json() as Promise<T>;
  }

  private getMap(source: MetadataSourceId): Map<string, NormalizedModelMetadata> {
    switch (source) {
      case 'openrouter':
        return this.openrouterMap;
      case 'models.dev':
        return this.modelsDevMap;
      case 'catwalk':
        return this.catwalkMap;
    }
  }

  // ─── Public API ─────────────────────────────────

  public isInitialized(source: 'openrouter' | 'models.dev' | 'catwalk'): boolean {
    return this.initializedSources.has(source);
  }

  public isAnyInitialized(): boolean {
    return this.initializedSources.size > 0;
  }

  /**
   * Look up a single model by source + source_path.
   * Returns undefined if the source has not been loaded or the path is not found.
   */
  public getMetadata(
    source: 'openrouter' | 'models.dev' | 'catwalk',
    sourcePath: string
  ): NormalizedModelMetadata | undefined {
    return this.getMap(source).get(sourcePath);
  }

  public findExactMetadata(provider: string, model: string): ResolvedModelMetadata | undefined {
    const candidates: Array<{ source: MetadataSourceId; sourcePath: string }> = [
      { source: 'models.dev', sourcePath: `${provider}.${model}` },
      { source: 'openrouter', sourcePath: `${provider}/${model}` },
      { source: 'catwalk', sourcePath: `${provider}.${model}` },
    ];

    for (const candidate of candidates) {
      const metadata = this.getMap(candidate.source).get(candidate.sourcePath);
      if (metadata) return { ...candidate, metadata };
    }

    return undefined;
  }

  /**
   * Search models within a source by substring match on id or name.
   * Returns lightweight { id, name } objects suitable for autocomplete.
   */
  public search(
    source: 'openrouter' | 'models.dev' | 'catwalk',
    query: string,
    limit = 50
  ): Array<{ id: string; name: string }> {
    const map = this.getMap(source);
    const lowerQuery = query.toLowerCase();
    const results: Array<{ id: string; name: string }> = [];

    for (const [key, meta] of map) {
      const architecture = meta.architecture;
      const searchableText = [
        key,
        meta.name,
        meta.description,
        architecture?.modality,
        ...(architecture?.input_modalities ?? []),
        ...(architecture?.output_modalities ?? []),
      ]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      if (!query || searchableText.includes(lowerQuery)) {
        results.push({ id: key, name: meta.name });
      }
    }

    // Prioritize matches that start with the query, then cap after ranking so
    // broad searches don't hide later multimodal models due to catalog order.
    if (query) {
      results.sort((a, b) => {
        const aStarts =
          a.id.toLowerCase().startsWith(lowerQuery) || a.name.toLowerCase().startsWith(lowerQuery);
        const bStarts =
          b.id.toLowerCase().startsWith(lowerQuery) || b.name.toLowerCase().startsWith(lowerQuery);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;
        return a.id.localeCompare(b.id);
      });
    }

    return results.slice(0, limit);
  }

  public getAllIds(source: 'openrouter' | 'models.dev' | 'catwalk'): string[] {
    return Array.from(this.getMap(source).keys());
  }

  private toSourceSummary(
    source: MetadataSourceId,
    map: Map<string, NormalizedModelMetadata>,
    error?: string
  ): MetadataSourceRefreshSummary {
    const initialized = map.size > 0 || this.initializedSources.has(source);

    if (!initialized) {
      this.initializedSources.delete(source);
    }

    return {
      source,
      initialized,
      count: map.size,
      ...(error ? { error } : {}),
    };
  }
}

/**
 * Merge per-field metadata overrides on top of a catalog entry.
 *
 * - Scalars (name, description, context_length) replace.
 * - Nested objects (pricing, architecture, top_provider) are spread-merged so
 *   partial overrides don't wipe untouched sibling keys.
 * - Arrays (supported_parameters, *_modalities) fully replace when present.
 *
 * When `base` is undefined (e.g. `source === 'custom'`), the overrides form the
 * entire result. When both `base` and `overrides` are empty/undefined, returns
 * undefined so callers can treat the alias as having no enriched metadata.
 */
export function mergeOverrides(
  base: NormalizedModelMetadata | undefined,
  overrides: MetadataOverrides | undefined
): NormalizedModelMetadata | undefined {
  if (!overrides) return base;

  const merged: NormalizedModelMetadata = {
    id: base?.id ?? '',
    name: base?.name ?? '',
    ...(base?.short_name !== undefined && { short_name: base.short_name }),
    ...(base?.description !== undefined && { description: base.description }),
    ...(base?.context_length !== undefined && { context_length: base.context_length }),
    ...(base?.architecture !== undefined && { architecture: { ...base.architecture } }),
    ...(base?.pricing !== undefined && { pricing: { ...base.pricing } }),
    ...(base?.supported_parameters !== undefined && {
      supported_parameters: [...base.supported_parameters],
    }),
    ...(base?.top_provider !== undefined && { top_provider: { ...base.top_provider } }),
    ...(base?.video !== undefined && { video: { ...base.video } }),
    ...(base?.image !== undefined && {
      image: {
        ...base.image,
        ...(base.image.supported_parameters !== undefined && {
          supported_parameters: { ...base.image.supported_parameters },
        }),
      },
    }),
  };

  if (overrides.name !== undefined) merged.name = overrides.name;
  if (overrides.short_name !== undefined) {
    const shortName = overrides.short_name.trim();
    if (shortName) merged.short_name = shortName;
  }
  if (overrides.description !== undefined) merged.description = overrides.description;
  if (overrides.context_length !== undefined) merged.context_length = overrides.context_length;

  if (overrides.pricing) {
    merged.pricing = { ...(merged.pricing ?? {}), ...overrides.pricing };
  }
  if (overrides.architecture) {
    merged.architecture = { ...(merged.architecture ?? {}), ...overrides.architecture };
  }
  if (overrides.top_provider) {
    merged.top_provider = { ...(merged.top_provider ?? {}), ...overrides.top_provider };
  }
  if (overrides.supported_parameters !== undefined) {
    merged.supported_parameters = overrides.supported_parameters;
  }
  if (overrides.image) {
    merged.image = {
      ...(merged.image ?? {}),
      ...(overrides.image.supported_parameters !== undefined && {
        supported_parameters: { ...overrides.image.supported_parameters },
      }),
      ...(overrides.image.supports_streaming !== undefined && {
        supports_streaming: overrides.image.supports_streaming,
      }),
    };
  }

  // If nothing meaningful ended up in merged, signal "no metadata".
  if (
    !merged.name &&
    merged.description === undefined &&
    merged.context_length === undefined &&
    merged.pricing === undefined &&
    merged.architecture === undefined &&
    merged.supported_parameters === undefined &&
    merged.top_provider === undefined &&
    merged.image === undefined &&
    merged.video === undefined
  ) {
    return undefined;
  }

  return merged;
}

const DISPLAY_TOKEN_OVERRIDES: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  gpt: 'GPT',
  llm: 'LLM',
  tts: 'TTS',
};

function humanizeModelName(model: string): string {
  const modelId = model.split('/').at(-1) ?? model;
  return modelId
    .split(/[-_.]+/)
    .filter(Boolean)
    .map(
      (token) =>
        DISPLAY_TOKEN_OVERRIDES[token.toLowerCase()] ??
        `${token[0]?.toUpperCase()}${token.slice(1)}`
    )
    .join(' ');
}

function inferModelType(model: string, configuredType?: ModelConfig['type']): ModelConfig['type'] {
  if (configuredType) return configuredType;
  const normalized = model.toLowerCase();
  if (/embed|embedding/.test(normalized)) return 'embeddings';
  if (/whisper|transcri|speech[-_.]?to[-_.]?text|(?:^|[-_.])stt(?:$|[-_.])/.test(normalized)) {
    return 'transcriptions';
  }
  if (/(?:^|[-_.])tts(?:$|[-_.])|text[-_.]?to[-_.]?speech/.test(normalized)) return 'speech';
  if (/dall[-_.]?e|(?:^|[/_.-])(flux|imagen)(?:$|[/_.-])/.test(normalized)) return 'image';
  return 'text';
}

function inferArchitecture(
  model: string,
  configuredType?: ModelConfig['type']
): NonNullable<NormalizedModelMetadata['architecture']> {
  switch (inferModelType(model, configuredType)) {
    case 'embeddings':
      return {
        modality: 'text->embeddings',
        input_modalities: ['text'],
        output_modalities: ['embeddings'],
      };
    case 'transcriptions':
      return {
        modality: 'audio->text',
        input_modalities: ['audio'],
        output_modalities: ['text'],
      };
    case 'speech':
      return {
        modality: 'text->audio',
        input_modalities: ['text'],
        output_modalities: ['audio'],
      };
    case 'image':
      return {
        modality: 'text->image',
        input_modalities: ['text'],
        output_modalities: ['image'],
      };
    default:
      return {
        modality: 'text->text',
        input_modalities: ['text'],
        output_modalities: ['text'],
      };
  }
}

function applyConfiguredModelType(
  metadata: NormalizedModelMetadata,
  configuredType?: ModelConfig['type']
): NormalizedModelMetadata {
  if (configuredType !== 'embeddings') return metadata;

  const inputModalities = metadata.architecture?.input_modalities ?? ['text'];
  return {
    ...metadata,
    architecture: {
      ...metadata.architecture,
      modality: `${inputModalities.join('+')}->embeddings`,
      input_modalities: inputModalities,
      output_modalities: ['embeddings'],
    },
  };
}

function getProviderModelConfig(
  provider: ProviderConfig | undefined,
  model: string
): ModelProviderConfig | undefined {
  if (!provider?.models || Array.isArray(provider.models)) return undefined;
  return provider.models[model];
}

function inferProviderFromModel(model: string): string | undefined {
  const normalized = (model.split('/').at(-1) ?? model).toLowerCase();
  if (normalized.includes('claude')) return 'anthropic';
  if (/^(gpt|o[134](?:-|$)|text-embedding|dall-e)/.test(normalized)) return 'openai';
  if (normalized.includes('gemini') || normalized.includes('imagen')) return 'google';
  if (normalized.includes('mistral') || normalized.includes('codestral')) return 'mistralai';
  return undefined;
}

function normalizeCatalogProvider(provider: string, model: string): string {
  switch (provider) {
    case 'openai-codex':
      return 'openai';
    case 'github-copilot':
      return inferProviderFromModel(model) ?? provider;
    default:
      return provider;
  }
}

export interface AutomaticModelIdentity {
  provider?: string;
  model: string;
  basis: 'pi_model' | 'target' | 'alias';
}

export function resolveAutomaticModelIdentity(
  aliasId: string,
  modelConfig: ModelConfig,
  providers: Record<string, ProviderConfig>
): AutomaticModelIdentity {
  if (modelConfig.pi_model) {
    return {
      provider: normalizeCatalogProvider(
        modelConfig.pi_model.provider,
        modelConfig.pi_model.model_id
      ),
      model: modelConfig.pi_model.model_id,
      basis: 'pi_model',
    };
  }

  const targets = (modelConfig.target_groups ?? [])
    .flatMap((group) => group.targets)
    .filter((target) => target.enabled !== false && !target.alias);
  const identities = targets.map((target) => {
    const provider = providers[target.provider!];
    const providerModel = getProviderModelConfig(provider, target.model!);
    const model = providerModel?.pi_ai_model_id ?? target.model!;
    const providerId =
      provider?.pi_ai_provider ?? inferProviderFromModel(model) ?? target.provider!;
    return { provider: normalizeCatalogProvider(providerId, model), model };
  });

  const unique = new Map(
    identities.map((identity) => [
      `${identity.provider.toLowerCase()}\0${identity.model.toLowerCase()}`,
      identity,
    ])
  );
  if (unique.size === 1) return { ...[...unique.values()][0]!, basis: 'target' };

  return { provider: inferProviderFromModel(aliasId), model: aliasId, basis: 'alias' };
}

/**
 * Fill `metadata.short_name` from `metadata.name` when no explicit override
 * set one. Explicit values (applied by `mergeOverrides`) always win.
 */
function withDefaultShortName(metadata: NormalizedModelMetadata, idHint?: string): void {
  if (metadata.short_name !== undefined || !metadata.name) return;
  const derived = deriveShortName(metadata.name, idHint ?? metadata.id);
  if (derived) metadata.short_name = derived;
}

export function resolveModelMetadata(
  aliasId: string,
  modelConfig: ModelConfig,
  providers: Record<string, ProviderConfig> = {},
  manager = ModelMetadataManager.getInstance()
): ResolvedModelMetadata | undefined {
  const configured = modelConfig.metadata;
  if (configured?.source === 'disabled') return undefined;

  if (configured?.source === 'custom') {
    const metadata = mergeOverrides(undefined, configured.overrides);
    if (metadata) withDefaultShortName(metadata, aliasId);
    return metadata
      ? { metadata: applyConfiguredModelType(metadata, modelConfig.type), source: 'heuristic' }
      : undefined;
  }

  if (
    configured?.source === 'openrouter' ||
    configured?.source === 'models.dev' ||
    configured?.source === 'catwalk'
  ) {
    const catalog = manager.getMetadata(configured.source, configured.source_path);
    const metadata = catalog ? mergeOverrides(catalog, configured.overrides) : undefined;
    if (metadata) withDefaultShortName(metadata, metadata.id || configured.source_path);
    return metadata
      ? {
          metadata: applyConfiguredModelType(metadata, modelConfig.type),
          source: configured.source,
          sourcePath: configured.source_path,
        }
      : undefined;
  }

  const identity = resolveAutomaticModelIdentity(aliasId, modelConfig, providers);
  const exact = identity.provider
    ? manager.findExactMetadata(identity.provider, identity.model)
    : undefined;
  if (exact) {
    let metadata = mergeOverrides(exact.metadata, configured?.overrides);
    if (metadata) {
      // models.dev/catwalk hits win exact lookup but carry no generation
      // capabilities; borrow them from the OpenRouter media catalogs. Copy
      // first: without overrides `metadata` is the cached catalog entry.
      if (identity.provider && (!metadata.image || !metadata.video)) {
        const media = manager.getMetadata('openrouter', `${identity.provider}/${identity.model}`);
        if (media && ((!metadata.image && media.image) || (!metadata.video && media.video))) {
          metadata = {
            ...metadata,
            ...(!metadata.image && media.image ? { image: media.image } : {}),
            ...(!metadata.video && media.video ? { video: media.video } : {}),
          };
        }
      }
      withDefaultShortName(metadata, metadata.id || identity.model);
    }
    return metadata
      ? { ...exact, metadata: applyConfiguredModelType(metadata, modelConfig.type) }
      : undefined;
  }

  const heuristic: NormalizedModelMetadata = {
    id: identity.model,
    name: humanizeModelName(identity.model),
    architecture: inferArchitecture(identity.model, modelConfig.type),
  };
  const metadata = mergeOverrides(heuristic, configured?.overrides);
  if (metadata) withDefaultShortName(metadata, metadata.id || identity.model);
  return metadata
    ? { metadata: applyConfiguredModelType(metadata, modelConfig.type), source: 'heuristic' }
    : undefined;
}

export function resolvePreferredApi(
  aliasId: string,
  modelConfig: ModelConfig,
  providers: Record<string, ProviderConfig> = {}
): ModelConfig['preferred_api'] {
  if (modelConfig.preferred_api !== undefined) return modelConfig.preferred_api;
  if (modelConfig.type !== undefined && modelConfig.type !== 'text') return undefined;

  const identity = resolveAutomaticModelIdentity(aliasId, modelConfig, providers);
  const provider = identity.provider?.toLowerCase() ?? '';
  const model = (identity.model.split('/').at(-1) ?? identity.model).toLowerCase();

  if (provider.includes('anthropic') || model.includes('claude')) return ['messages'];
  if (/^(gpt|o[134])(?:-|$)/.test(model)) return ['responses'];
  if (/^gemini(?:-|$)/.test(model)) return ['gemini'];
  return ['chat_completions'];
}
