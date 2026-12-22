import crypto from 'crypto';

import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { Api, Model as PiAiModel } from '@earendil-works/pi-ai';
import { FastifyInstance } from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { getConfig, isKeyDisabled } from '../../config';
import type { ModelConfig, PlexusConfig, ProviderConfig } from '../../config';
import {
  applyQuirkOverlay,
  resolveInlineQuirks,
} from '../../services/dispatch/dispatcher-auto-compat';
import { createAliasCodexEffortResolver } from '../../services/models/alias-codex-efforts';
import { resolveAliasServiceTiers } from '../../services/models/alias-service-tiers';
import {
  ModelMetadataManager,
  resolveAutomaticModelIdentity,
  resolveModelMetadata,
  resolvePreferredApi,
} from '../../services/models/model-metadata-manager';
import { deriveShortName } from '../../services/models/short-name';
import { PricingManager } from '../../services/observability/pricing-manager';
import { getCatalogModel } from '../../services/pi-ai/catalog';
import { providerAllowsKey } from '../../services/routing/key-access-policy';
import { listAllows, type ScopeLists } from '../../services/routing/scope-match';
import {
  configuredKeyPolicy,
  isRequestIpAllowed,
  type PlexusApiKeyAuthResult,
  validatePlexusApiKey,
} from '../../utils/auth';
import { renderModelsUiPage } from './models-ui';

let v1ModelsLastHash: string | null = null;
let v1ModelsLastModified: string | null = null;
let openrouterModelsLastHash: string | null = null;
let openrouterModelsLastModified: string | null = null;

const MODEL_CREATED_AT = Math.floor(Date.now() / 1000);

const MUSE_CODE_STATIC_METADATA = {
  family: 'avocado',
  release_date: '2026-09-02',
  is_hidden: false,
  options: {
    reasoningEffort: 'high',
    forceReasoning: true,
    include: ['reasoning.encrypted_content'],
    temperature: 0.9,
    top_p: 0.9,
  },
  variants: {
    minimal: { reasoningEffort: 'minimal' },
    low: { reasoningEffort: 'low' },
    medium: { reasoningEffort: 'medium' },
    high: { reasoningEffort: 'high' },
    xhigh: { reasoningEffort: 'xhigh' },
    max: { reasoningEffort: 'max' },
  },
};

interface AliasInlineTarget {
  provider: string;
  model: string;
  apiType: string;
  quirks: NonNullable<ProviderConfig['pi_ai_quirks']>;
}

const SUPPORTED_EFFORT_VALUES: Record<string, true> = {
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

/**
 * OpenRouter-style `reasoning.supported_efforts`: pi's `off` becomes `none`;
 * levels outside the OpenRouter vocabulary (e.g. `ultra`) are dropped.
 */
function toSupportedEfforts(options: { values: string[] }[] | undefined): string[] {
  const efforts: string[] = [];
  for (const value of options?.[0]?.values ?? []) {
    const effort = value === 'off' ? 'none' : value;
    if (effort === 'none' || Object.hasOwn(SUPPORTED_EFFORT_VALUES, effort)) efforts.push(effort);
  }
  return efforts;
}

/**
 * Map a resolved pi-ai builtin `api` to the quirks target key it describes.
 * Used when an alias names multiple wire APIs and the builtin unambiguously
 * determines which quirks block applies.
 */
function quirksTargetForBuiltinApi(api: string | undefined): string | undefined {
  switch (api) {
    case 'openai-completions':
      return 'chat';
    case 'openai-responses':
    case 'openai-codex-responses':
    case 'azure-openai-responses':
      return 'responses';
    case 'anthropic-messages':
      return 'messages';
    case 'google-generative-ai':
    case 'google-generative-ai-vertex':
      return 'gemini';
    default:
      return undefined;
  }
}

/**
 * The target + wire API an alias advertises quirks from, along with that
 * provider's explicit quirks. Used to overlay quirks onto a resolved pi-ai
 * builtin (or to advertise quirks inline when there is none).
 *
 * The source is the first target that serves requests: groups are tried in
 * order, concrete targets precede alias-ref expansions within a group, and
 * `in_order` serves concrete targets in declaration order. An alias-ref-only
 * first group (nested quirks unresolvable here) or a dynamic selector with
 * multiple concrete targets (first target unreliable) suppresses the
 * advertisement instead of misrepresenting capabilities.
 *
 * The quirks block is selected from the alias's single preferred API when
 * unambiguous; otherwise the resolved builtin's wire shape decides it, rather
 * than an arbitrary first entry.
 */
function resolveAliasInlineTarget(
  modelConfig: ModelConfig,
  providers: Record<string, ProviderConfig>,
  preferredApi: string[] | undefined,
  builtinApi: string | undefined
): AliasInlineTarget | undefined {
  for (const group of modelConfig.target_groups ?? []) {
    const concrete = group.targets.filter(
      (target) => target.enabled !== false && target.provider && target.model
    );
    const hasAliasRef = group.targets.some((target) => target.enabled !== false && target.alias);
    if (concrete.length === 0 && !hasAliasRef) continue;
    // The first serving group is alias-ref-only: the nested alias serves, and
    // its quirks aren't resolvable from this alias's provider map.
    if (concrete.length === 0) return undefined;
    // A dynamic selector picks among the concrete targets at request time, so
    // the first declared one isn't a reliable advertisement source.
    if (concrete.length > 1 && group.selector !== 'in_order') return undefined;
    const target = concrete[0]!;
    const quirks = providers[target.provider!]?.pi_ai_quirks;
    if (!quirks) return undefined;
    let apiType: string | undefined;
    if (preferredApi?.length === 1) {
      apiType = preferredApi[0] === 'chat_completions' ? 'chat' : preferredApi[0];
    } else {
      apiType = quirksTargetForBuiltinApi(builtinApi);
    }
    if (!apiType) return undefined;
    return { provider: target.provider!, model: target.model!, apiType, quirks };
  }
  return undefined;
}

type DiscoveryPolicy = ScopeLists & { keyName?: string };

export function discoverableModels(config: PlexusConfig, request: FastifyRequest) {
  const { keyName, keyConfig } = request as FastifyRequest & Partial<PlexusApiKeyAuthResult>;
  return visibleAliases(config, [{ keyName, ...configuredKeyPolicy(keyConfig) }]);
}

/** Discovery follows alias references but ignores transient cooldown and capacity. */
function visibleAliases(config: PlexusConfig, policies: DiscoveryPolicy[]) {
  const aliases = Object.entries(config.models ?? {});
  const restrictProviders =
    policies.some((p) => p.allowedProviders || p.excludedProviders) ||
    Object.values(config.providers ?? {}).some((provider) => provider.allowedKeys !== undefined);
  if (!policies.length) {
    if (!restrictProviders) return aliases;
    policies.push({});
  }
  const visited = new Set<ModelConfig>();
  function hasAllowedTarget(model: ModelConfig): boolean {
    if (visited.has(model)) return false;
    visited.add(model);
    for (const group of model.target_groups ?? []) {
      for (const target of group.targets) {
        if (target.enabled === false) continue;
        if (target.alias) {
          const nested =
            config.models[target.alias] ??
            Object.values(config.models).find((candidate) =>
              candidate.additional_aliases?.includes(target.alias!)
            );
          if (nested && hasAllowedTarget(nested)) return true;
          continue;
        }
        const provider = target.provider;
        if (
          provider &&
          config.providers[provider] &&
          config.providers[provider].enabled !== false &&
          policies.every((p) =>
            providerAllowsKey(provider, config.providers[provider]!, p.keyName, p)
          )
        )
          return true;
      }
    }
    return false;
  }

  return aliases.filter(([id, model]) => {
    if (!policies.every((p) => listAllows(p.allowedModels, p.excludedModels, id))) return false;
    if (!restrictProviders) return true;
    visited.clear();
    return hasAllowedTarget(model);
  });
}

export async function registerModelsRoute(fastify: FastifyInstance) {
  /**
   * GET /v1/models
   * Returns a list of available model aliases configured in the database,
   * following the OpenRouter/OpenAI model list format.
   *
   * Metadata is resolved automatically from each alias's canonical target by
   * default. Explicit catalog links and per-field overrides remain supported.
   *
   * Note: Direct provider/model syntax (e.g., "stima/gemini-2.5-flash") is NOT
   * included in this list, as it's intended for debugging only.
   */
  fastify.get('/v1/models', async (request, reply) => {
    const config = getConfig();
    const policies: DiscoveryPolicy[] = [];
    const authorization = request.headers.authorization;
    const apiKey = request.headers['x-api-key'] ?? request.headers['x-goog-api-key'];
    const query = request.query as { key?: unknown; ui?: string };
    const keyName = query.key;
    reply.header('Vary', 'Authorization, X-Api-Key, X-Goog-Api-Key');
    if (authorization !== undefined || apiKey !== undefined) {
      const token =
        authorization !== undefined
          ? /^Bearer\s+(\S+)$/i.exec(authorization)?.[1]
          : typeof apiKey === 'string' && apiKey;
      const auth = token && validatePlexusApiKey(token, request);
      if (!auth) return reply.code(401).send({ error: 'Invalid bearer token' });
      policies.push({ keyName: auth.keyName, ...configuredKeyPolicy(auth.keyConfig) });
    }
    if (keyName !== undefined) {
      if (typeof keyName !== 'string' || !keyName)
        return reply.code(400).send({ error: 'Expected one key name' });
      const key = config.keys && Object.hasOwn(config.keys, keyName) && config.keys[keyName];
      if (
        !key ||
        isKeyDisabled(key) ||
        !isRequestIpAllowed(request, key.allowedIps, config.trustedProxies)
      ) {
        return reply.code(404).send({ error: 'Key not found' });
      }
      policies.push({ keyName, ...configuredKeyPolicy(key) });
    }
    const visible = visibleAliases(config, policies);
    const metadataManager = ModelMetadataManager.getInstance();
    const wantsUi = 'ui' in query;

    const created = MODEL_CREATED_AT;
    const hasVisionFallthrough = !!config.vision_fallthrough;

    const resolveCodexEfforts = createAliasCodexEffortResolver(
      config.models,
      config.providers ?? {}
    );
    const codexEfforts = await Promise.all(visible.map(([id]) => resolveCodexEfforts(id)));
    const models = visible.map(([aliasId, modelConfig], index) => {
      const automaticIdentity = resolveAutomaticModelIdentity(
        aliasId,
        modelConfig,
        config.providers
      );
      let piModelConfig = modelConfig?.pi_model;
      const preferredApi = resolvePreferredApi(aliasId, modelConfig, config.providers);
      const hasTargetQuirks = (modelConfig.target_groups ?? []).some((group) =>
        group.targets.some(
          (target) =>
            target.enabled !== false &&
            target.provider &&
            config.providers[target.provider]?.pi_ai_quirks
        )
      );
      const hasTargetPiAiProvider = (modelConfig.target_groups ?? []).some((group) =>
        group.targets.some(
          (target) =>
            target.enabled !== false &&
            !!target.provider &&
            !!config.providers[target.provider]?.pi_ai_provider
        )
      );

      // Resolve a pi-ai builtin regardless of inline quirks so advertised
      // capabilities can be the builtin OVERLAID with the target's quirks. A
      // quirks-only target with no explicit `pi_ai_provider` link keeps its
      // previous inline-only advertisement rather than fabricating an identity.
      const canResolveBuiltin = !hasTargetQuirks || hasTargetPiAiProvider;
      if (canResolveBuiltin && !piModelConfig && automaticIdentity.provider) {
        const inferred = getCatalogModel(automaticIdentity.provider, automaticIdentity.model);
        if (inferred) {
          piModelConfig = {
            provider: automaticIdentity.provider,
            model_id: automaticIdentity.model,
          };
        }
      }
      let piModel: PiAiModel<Api> | null = null;
      if (piModelConfig) {
        piModel = getCatalogModel(piModelConfig.provider, piModelConfig.model_id);
      }

      // Overlay quirks onto the builtin even when an explicit `pi_model` link
      // is configured; a multi-API alias selects the quirks block from the
      // resolved builtin's wire shape rather than an arbitrary first entry.
      const inlineTarget = hasTargetQuirks
        ? resolveAliasInlineTarget(modelConfig, config.providers, preferredApi, piModel?.api)
        : undefined;
      const inlineTraits = inlineTarget
        ? resolveInlineQuirks(inlineTarget.quirks, inlineTarget.apiType, inlineTarget.model)
        : undefined;

      // Capability source: builtin overlaid with quirks when both exist,
      // otherwise whichever is present. Inline-only quirks keep their existing
      // advertised shape; a resolvable builtin is never skipped just because
      // quirks are present.
      const advertised: PiAiModel<Api> | ReturnType<typeof resolveInlineQuirks> | null =
        piModel && inlineTarget
          ? (applyQuirkOverlay(
              piModel,
              inlineTarget.quirks,
              inlineTarget.apiType,
              inlineTarget.model
            ) as PiAiModel<Api>)
          : (piModel ?? inlineTraits);

      // Look up pi compat options if an advertised capability record exists.
      // `serviceTierFormat` is a Plexus-only dispatch hint, not a pi-ai compat
      // field, so it is never advertised to clients.
      let piOptions: Record<string, unknown> | undefined;
      if (advertised?.compat && Object.keys(advertised.compat).length > 0) {
        const { serviceTierFormat: _serviceTierFormat, ...compat } = advertised.compat as Record<
          string,
          unknown
        >;
        if (Object.keys(compat).length > 0) piOptions = compat;
      }

      // Canonical reasoning effort levels from the pi-ai model record
      // (thinkingLevelMap). Exposed so clients can offer a real effort picker
      // (e.g. OpenCode) instead of relying on fallback behavior. Values use
      // pi's canonical vocabulary ('off' | 'minimal' | 'low' | 'medium' |
      // 'high' | 'xhigh' | 'max'); clients map them to provider-native values.
      const inlineLevels =
        inlineTraits?.reasoning === true && inlineTraits.thinkingLevelMap
          ? Object.entries(inlineTraits.thinkingLevelMap)
              .filter(([, value]) => value !== null)
              .map(([level]) => level)
          : [];
      // A builtin (overlaid) model reports its full supported level window via
      // pi-ai; an inline-only model advertises exactly the declared levels.
      let reasoningOptions: { type: 'effort'; values: string[] }[] | undefined;
      if (piModel && advertised?.reasoning === true) {
        reasoningOptions = [
          { type: 'effort', values: [...getSupportedThinkingLevels(advertised as PiAiModel<Api>)] },
        ];
      } else if (inlineLevels.length > 0) {
        reasoningOptions = [{ type: 'effort', values: inlineLevels }];
      }
      const codex = codexEfforts[index];
      if (codex) {
        if (codex.values !== undefined) {
          reasoningOptions =
            codex.values.length > 0 ? [{ type: 'effort', values: codex.values }] : undefined;
        }
        piOptions = {
          ...piOptions,
          supportsConfigurationUpdate: codex.supportsConfigurationUpdate,
        };
      }

      const supportedEfforts = toSupportedEfforts(reasoningOptions);
      const serviceTiers = resolveAliasServiceTiers(aliasId, config.models, config.providers ?? {});
      const base = {
        id: aliasId,
        object: 'model' as const,
        created,
        owned_by: 'plexus',
        type: modelConfig.type ?? 'text',
        ...(preferredApi !== undefined && { preferred_api: preferredApi }),
        ...(piModelConfig && { pi_provider: piModelConfig.provider }),
        ...(piModelConfig && { pi_model: piModelConfig.model_id }),
        ...(piOptions !== undefined && { pi_options: piOptions }),
        ...(reasoningOptions !== undefined && { reasoning_options: reasoningOptions }),
        ...(supportedEfforts.length > 0 && { reasoning: { supported_efforts: supportedEfforts } }),
        ...(serviceTiers !== undefined && { service_tiers: serviceTiers }),
      };

      const enriched = resolveModelMetadata(
        aliasId,
        modelConfig,
        config.providers,
        metadataManager
      )?.metadata;
      if (!enriched) {
        if (hasVisionFallthrough && modelConfig.use_image_fallthrough) {
          return {
            ...base,
            architecture: {
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
            },
          };
        }
        return base;
      }

      const result: Record<string, unknown> = {
        ...base,
        name: enriched.name,
        ...(enriched.short_name !== undefined && { short_name: enriched.short_name }),
        ...(enriched.description !== undefined && { description: enriched.description }),
        ...(enriched.context_length !== undefined && { context_length: enriched.context_length }),
        ...(enriched.architecture !== undefined && { architecture: enriched.architecture }),
        ...(enriched.pricing !== undefined && { pricing: enriched.pricing }),
        ...(enriched.supported_parameters !== undefined && {
          supported_parameters: enriched.supported_parameters,
        }),
        ...(enriched.top_provider !== undefined && { top_provider: enriched.top_provider }),
        ...(enriched.image !== undefined && { image: enriched.image }),
        ...(enriched.video !== undefined && { video: enriched.video }),
      };

      if (hasVisionFallthrough && modelConfig.use_image_fallthrough) {
        const arch = (result.architecture ?? {}) as Record<string, unknown>;
        const inputModalities = (arch.input_modalities as string[] | undefined) ?? [];
        if (!inputModalities.includes('image')) {
          result.architecture = {
            ...arch,
            input_modalities: [...inputModalities, 'image'],
          };
        }
        if (!arch.output_modalities) {
          result.architecture = {
            ...(result.architecture as Record<string, unknown>),
            output_modalities: ['text'],
          };
        }
      }

      return result;
    });

    const payload = {
      object: 'list',
      data: models,
    };
    const payloadString = JSON.stringify(payload);

    if (wantsUi) {
      // The viewer is intentionally unauthenticated like /v1/models itself:
      // a self-contained page reusing only Plexus theme tokens (no admin UI).
      return reply
        .header('Cache-Control', 'no-cache')
        .type('text/html; charset=utf-8')
        .send(renderModelsUiPage(payloadString, models.length));
    }

    // Computing the hash on the fly of the fully serialized JSON is explicitly
    // accepted here as benchmarks show it is extremely fast (<0.01ms for 12KB)
    // and avoids complex state invalidation logic for ETags.
    const hash = crypto.createHash('sha256').update(payloadString).digest('hex');

    // The shared modification date describes only the public catalog, not key-specific views.
    const filtered = authorization !== undefined || apiKey !== undefined || keyName !== undefined;
    if (!filtered && (hash !== v1ModelsLastHash || !v1ModelsLastModified)) {
      v1ModelsLastHash = hash;
      v1ModelsLastModified = new Date().toUTCString();
    }
    // no-cache forces revalidation (ETag/304 below still applies) and stops
    // browsers heuristically serving a stale list when only Last-Modified is sent.
    reply.header('Cache-Control', 'no-cache');
    reply.header('ETag', `"${hash}"`);
    if (!filtered) reply.header('Last-Modified', v1ModelsLastModified);

    const ifNoneMatch = request.headers['if-none-match'];
    const ifModifiedSince = request.headers['if-modified-since'];

    const cleanIfNoneMatch = ifNoneMatch
      ? ifNoneMatch.replace(/^W\//, '').replace(/^"|"$/g, '')
      : null;
    const etagMatches =
      cleanIfNoneMatch === hash || ifNoneMatch === `"${hash}"` || ifNoneMatch === hash;

    const lastModifiedMatches = !!(
      !filtered &&
      ifModifiedSince &&
      v1ModelsLastModified &&
      (ifModifiedSince === v1ModelsLastModified ||
        Date.parse(ifModifiedSince) >= Date.parse(v1ModelsLastModified))
    );

    if (ifNoneMatch) {
      if (etagMatches) {
        return reply.status(304).send();
      }
    } else if (lastModifiedMatches) {
      return reply.status(304).send();
    }

    return reply.type('application/json').send(payloadString);
  });

  /**
   * GET /v1/metadata/search
   * Search model metadata from a configured external catalog source.
   * Intended for frontend autocomplete when assigning metadata to an alias.
   *
   * Query parameters:
   *   - source (required): "openrouter" | "models.dev" | "catwalk"
   *   - q (optional): substring search query
   *   - limit (optional): max results to return (default 50, max 200)
   *
   * Returns: { data: [{ id, name }], count }
   */
  fastify.get('/v1/metadata/search', async (request, reply) => {
    const metadataManager = ModelMetadataManager.getInstance();
    const query = request.query as { source?: string; q?: string; limit?: string };

    const source = query.source as 'openrouter' | 'models.dev' | 'catwalk' | undefined;
    if (!source || !['openrouter', 'models.dev', 'catwalk'].includes(source)) {
      // Note: 'custom' is intentionally rejected — there's no catalog to search.
      return reply.status(400).send({
        error: `Missing or invalid 'source' parameter. Must be one of: openrouter, models.dev, catwalk`,
      });
    }

    if (!metadataManager.isInitialized(source)) {
      return reply.status(503).send({
        error: `Metadata source '${source}' is not yet loaded or failed to load`,
      });
    }

    const q = query.q ?? '';
    const limit = query.limit ? Math.min(parseInt(query.limit, 10) || 50, 200) : 50;
    const results = metadataManager.search(source, q, limit);

    return reply.send({
      data: results,
      count: results.length,
    });
  });

  /**
   * GET /v1/metadata/lookup
   * Return the full normalized metadata for a single model in a catalog source.
   * Used by the frontend to auto-populate the override form when a user enables
   * "Override catalog fields" — so the user sees the current values and can
   * tweak them rather than starting blank.
   *
   * Query parameters:
   *   - source (required): "openrouter" | "models.dev" | "catwalk"
   *   - source_path (required): the model id within the source
   *
   * Returns: the NormalizedModelMetadata record, or 404 if not found.
   */
  fastify.get('/v1/metadata/lookup', async (request, reply) => {
    const metadataManager = ModelMetadataManager.getInstance();
    const query = request.query as { source?: string; source_path?: string };

    const source = query.source as 'openrouter' | 'models.dev' | 'catwalk' | undefined;
    if (!source || !['openrouter', 'models.dev', 'catwalk'].includes(source)) {
      return reply.status(400).send({
        error: `Missing or invalid 'source' parameter. Must be one of: openrouter, models.dev, catwalk`,
      });
    }

    if (!query.source_path) {
      return reply.status(400).send({ error: `Missing 'source_path' parameter` });
    }

    if (!metadataManager.isInitialized(source)) {
      return reply.status(503).send({
        error: `Metadata source '${source}' is not yet loaded or failed to load`,
      });
    }

    const metadata = metadataManager.getMetadata(source, query.source_path);
    if (!metadata) {
      return reply.status(404).send({
        error: `No metadata found for '${query.source_path}' in source '${source}'`,
      });
    }

    // Attach the derived default (copied, never mutating the catalog map) so
    // the frontend override form can show and pre-fill it.
    const shortName = deriveShortName(metadata.name, metadata.id);
    return reply.send({ data: { ...metadata, ...(shortName && { short_name: shortName }) } });
  });

  /**
   * GET /v1/openrouter/models
   * Returns a list of OpenRouter model slugs, optionally filtered by a search query.
   * Query parameter: ?q=search-term
   */
  fastify.get('/v1/openrouter/models', async (request, reply) => {
    const pricingManager = PricingManager.getInstance();

    if (!pricingManager.isInitialized()) {
      return reply.status(503).send({
        error: 'OpenRouter pricing data not yet loaded',
      });
    }

    const query = (request.query as { q?: string }).q || '';
    const slugs = pricingManager.searchModelSlugs(query);

    const payload = {
      data: slugs,
      count: slugs.length,
    };
    const payloadString = JSON.stringify(payload);

    // Computing the hash on the fly of the fully serialized JSON is explicitly
    // accepted here as benchmarks show it is extremely fast (<0.01ms for 12KB)
    // and avoids complex state invalidation logic for ETags.
    const hash = crypto.createHash('sha256').update(payloadString).digest('hex');

    if (hash !== openrouterModelsLastHash || !openrouterModelsLastModified) {
      openrouterModelsLastHash = hash;
      openrouterModelsLastModified = new Date().toUTCString();
    }

    reply.header('Cache-Control', 'no-cache');
    reply.header('ETag', `"${hash}"`);
    reply.header('Last-Modified', openrouterModelsLastModified);

    const ifNoneMatch = request.headers['if-none-match'];
    const ifModifiedSince = request.headers['if-modified-since'];

    const cleanIfNoneMatch = ifNoneMatch
      ? ifNoneMatch.replace(/^W\//, '').replace(/^"|"$/g, '')
      : null;
    const etagMatches =
      cleanIfNoneMatch === hash || ifNoneMatch === `"${hash}"` || ifNoneMatch === hash;

    const lastModifiedMatches = !!(
      ifModifiedSince &&
      openrouterModelsLastModified &&
      (ifModifiedSince === openrouterModelsLastModified ||
        Date.parse(ifModifiedSince) >= Date.parse(openrouterModelsLastModified))
    );

    if (ifNoneMatch) {
      if (etagMatches) {
        return reply.status(304).send();
      }
    } else if (lastModifiedMatches) {
      return reply.status(304).send();
    }

    return reply.type('application/json').send(payloadString);
  });
}

/**
 * GET /v1/muse-code/models and /muse-code/models
 * Returns configured aliases in the catalog format expected by the Muse CLI.
 * The Muse CLI ignores the path in base_url and always requests
 * {origin}/muse-code/models, so both paths are registered.
 * These routes are registered in the authenticated inference scope.
 */
export async function registerMuseCodeModelsRoute(fastify: FastifyInstance) {
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const config = getConfig();
    const metadataManager = ModelMetadataManager.getInstance();

    const data = discoverableModels(config, request).flatMap(([id, modelConfig]) => {
      const metadata = resolveModelMetadata(
        id,
        modelConfig,
        config.providers,
        metadataManager
      )?.metadata;
      const pricing = metadata?.pricing;
      const contextLimit = metadata?.context_length ?? metadata?.top_provider?.context_length;
      const outputLimit = metadata?.top_provider?.max_completion_tokens;
      if (!metadata || !contextLimit || !outputLimit || !pricing?.prompt || !pricing.completion) {
        return [];
      }

      const capabilities = new Set(metadata.supported_parameters);
      const automaticIdentity = resolveAutomaticModelIdentity(id, modelConfig, config.providers);
      const piModelConfig =
        modelConfig.pi_model ??
        (automaticIdentity.provider
          ? {
              provider: automaticIdentity.provider,
              model_id: automaticIdentity.model,
            }
          : undefined);
      const piModel = piModelConfig
        ? getCatalogModel(piModelConfig.provider, piModelConfig.model_id)
        : null;

      return [
        {
          id,
          object: 'model' as const,
          created: MODEL_CREATED_AT,
          owned_by: 'meta',
          metadata: {
            'muse-code': {
              name: id,
              ...MUSE_CODE_STATIC_METADATA,
              attachment: metadata.architecture?.input_modalities?.includes('image') ?? false,
              reasoning: piModel?.reasoning ?? capabilities.has('reasoning'),
              temperature: capabilities.has('temperature'),
              tool_call: capabilities.has('tools') || capabilities.has('tool_choice'),
              modalities: {
                input: metadata.architecture?.input_modalities ?? [],
                output: metadata.architecture?.output_modalities ?? [],
              },
              limit: {
                context: contextLimit,
                output: outputLimit,
              },
              cost: {
                currency: 'USD',
                input: pricing.prompt,
                output: pricing.completion,
                cached: pricing.input_cache_read ?? pricing.prompt,
              },
            },
          },
        },
      ];
    });

    return reply.type('application/json').send({ object: 'list', data });
  };

  fastify.get('/v1/muse-code/models', handler);
  fastify.get('/muse-code/models', handler);
}
