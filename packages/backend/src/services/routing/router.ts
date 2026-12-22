import {
  getConfig,
  getProviderTypes,
  type ModelConfig,
  ModelProviderConfig,
  ModelTarget,
  type ModelTargetGroup,
  type PlexusConfig,
  ProviderConfig,
} from '../../config';
import {
  getApiBaseType,
  hasDecisionsProtocol,
  isApiSubtype,
  isDecisionsTargetApiType,
  isImageTargetApiType,
  isVideoTargetApiType,
  normalizeApiAccessList,
} from '../../utils/api-format';
import { logger } from '../../utils/logger';
import { ConcurrencyTracker } from '../runtime/concurrency-tracker';
import { CooldownManager } from '../runtime/cooldown-manager';
import { BackgroundExplorer } from './background-explorer';
import type { RouteAccess } from './key-access-policy';
import { EnrichedModelTarget, type PromptTokenEstimate } from './selectors/base';
import { SelectorFactory } from './selectors/factory';
import { type ServiceTierSplit, splitServiceTierSuffix } from './service-tier-suffix';
import { StickySessionManager } from './sticky-session-manager';

export class RouteSelectionError extends Error {
  constructor(
    message: string,
    readonly previewStatus = 503
  ) {
    super(message);
  }
}

export interface RouteResult {
  provider: string;
  model: string;
  config: ProviderConfig;
  modelConfig?: ModelProviderConfig;
  incomingModelAlias?: string;
  canonicalModel?: string;
}

function tryParseDirectGroup(modelName: string): { aliasName: string; groupName: string } | null {
  if (!modelName.startsWith('direct/')) return null;
  const withoutPrefix = modelName.substring(7);
  const firstSlashIndex = withoutPrefix.indexOf('/');
  if (firstSlashIndex === -1) return null;
  return {
    aliasName: withoutPrefix.substring(0, firstSlashIndex),
    groupName: withoutPrefix.substring(firstSlashIndex + 1),
  };
}

function findAlias(config: ReturnType<typeof getConfig>, modelName: string) {
  let alias = config.models?.[modelName];
  let canonicalModel = modelName;

  if (!alias && config.models) {
    for (const [key, value] of Object.entries(config.models)) {
      if (value.additional_aliases?.includes(modelName)) {
        alias = value;
        canonicalModel = key;
        break;
      }
    }
  }
  return { alias, canonicalModel };
}

async function filterGroupTargets(
  enabledTargets: (ModelTarget & { provider: string; model: string })[],
  config: ReturnType<typeof getConfig>,
  alias: ModelConfig,
  incomingApiType?: string,
  logModelName?: string
): Promise<EnrichedModelTarget[]> {
  if (enabledTargets.length === 0) return [];

  // 2. Cooldown filter
  const cooldownExempt = enabledTargets.filter(
    (t) => config.providers[t.provider]?.disable_cooldown === true
  );
  const cooldownEligible = enabledTargets.filter(
    (t) => config.providers[t.provider]?.disable_cooldown !== true
  );

  const healthyEligible =
    await CooldownManager.getInstance().filterHealthyTargets(cooldownEligible);

  if (logModelName) {
    if (healthyEligible.length < cooldownEligible.length) {
      logger.warn(
        `Router: ${cooldownEligible.length - healthyEligible.length} target(s) for '${logModelName}' were filtered out due to cooldowns.`
      );
    }
    if (cooldownExempt.length > 0) {
      logger.debug(
        `Router: ${cooldownExempt.length} target(s) for '${logModelName}' bypassed cooldown check (disable_cooldown=true).`
      );
    }
  }

  let healthyTargets = [...healthyEligible, ...cooldownExempt];

  if (healthyTargets.length === 0) return [];

  // 2.5 Concurrency filter
  const concurrencyExempt = healthyTargets.filter((t) => {
    const providerConfig = config.providers[t.provider];
    const modelConfig =
      providerConfig && !Array.isArray(providerConfig.models) && providerConfig.models
        ? providerConfig.models[t.model]
        : undefined;
    return providerConfig?.maxConcurrency == null && modelConfig?.maxConcurrency == null;
  });
  const concurrencyEligible = healthyTargets.filter((t) => {
    const providerConfig = config.providers[t.provider];
    const modelConfig =
      providerConfig && !Array.isArray(providerConfig.models) && providerConfig.models
        ? providerConfig.models[t.model]
        : undefined;
    return providerConfig?.maxConcurrency != null || modelConfig?.maxConcurrency != null;
  });

  const concurrencyHealthy = concurrencyEligible.filter((t) => {
    const providerConfig = config.providers[t.provider];
    if (providerConfig?.maxConcurrency != null) {
      const count = ConcurrencyTracker.getInstance().getProviderCount(t.provider);
      logger.debug(
        `Router: concurrency check for ${t.provider}/${t.model}: providerCount=${count}, maxConcurrency=${providerConfig.maxConcurrency}`
      );
      if (count >= providerConfig.maxConcurrency) return false;
    }
    const modelConfig =
      providerConfig && !Array.isArray(providerConfig.models) && providerConfig.models
        ? providerConfig.models[t.model]
        : undefined;
    if (modelConfig?.maxConcurrency != null) {
      const count = ConcurrencyTracker.getInstance().getTargetCount(t.provider, t.model);
      logger.debug(
        `Router: concurrency check for ${t.provider}/${t.model}: targetCount=${count}, maxConcurrency=${modelConfig.maxConcurrency}`
      );
      if (count >= modelConfig.maxConcurrency) return false;
    }
    return true;
  });

  if (logModelName) {
    logger.debug(
      `Router: concurrency filter for '${logModelName}': exempt=[${concurrencyExempt.map((t) => t.provider + '/' + t.model).join(', ')}], eligible=[${concurrencyEligible.map((t) => t.provider + '/' + t.model).join(', ')}], healthy=[${concurrencyHealthy.map((t) => t.provider + '/' + t.model).join(', ')}]`
    );
    if (concurrencyHealthy.length < concurrencyEligible.length) {
      logger.warn(
        `Router: ${concurrencyEligible.length - concurrencyHealthy.length} target(s) for '${logModelName}' were filtered out due to concurrency limits.`
      );
    }
  }

  // Merge back preserving original order — concurrencyExempt and concurrencyHealthy
  // are subsets of the original healthyTargets list, so we iterate the original
  // order and include each target if it appears in either set.
  const concurrencyExemptSet = new Set(concurrencyExempt);
  const concurrencyHealthySet = new Set(concurrencyHealthy);
  healthyTargets = healthyTargets.filter(
    (t) => concurrencyExemptSet.has(t) || concurrencyHealthySet.has(t)
  );

  if (healthyTargets.length === 0) return [];

  // 3. Embeddings type filter
  if (incomingApiType === 'embeddings') {
    const embeddingsTargets = healthyTargets.filter((target) => {
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;

      if (!Array.isArray(providerConfig.models) && providerConfig.models) {
        const modelConfig = providerConfig.models[target.model];
        if (modelConfig?.type === 'embeddings') return true;
        if (modelConfig?.type === 'text') return false;
      }

      if (alias.type === 'embeddings') return true;
      const providerTypes = getProviderTypes(providerConfig);
      return providerTypes.includes('embeddings') || providerTypes.includes('gemini');
    });

    if (embeddingsTargets.length > 0) {
      if (logModelName) {
        logger.debug(
          `Router: Filtered to ${embeddingsTargets.length} embeddings-compatible targets (from ${healthyTargets.length} total).`
        );
      }
      healthyTargets = embeddingsTargets;
    } else if (logModelName) {
      logger.warn(
        `Router: No embeddings-compatible targets found for '${logModelName}'. Falling back to all healthy targets.`
      );
    }
  }

  // 3.4. Video capability filter: `videos` and `videos:<subtype>` need a video protocol.
  if (incomingApiType && getApiBaseType(incomingApiType.toLowerCase()) === 'videos') {
    healthyTargets = healthyTargets.filter((target) => {
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;
      const modelConfig =
        Array.isArray(providerConfig.models) || !providerConfig.models
          ? undefined
          : providerConfig.models[target.model];
      const accessVia = modelConfig?.access_via;
      if (modelConfig?.type !== undefined && modelConfig.type !== 'video') return false;
      const availableTypes =
        accessVia && accessVia.length > 0
          ? normalizeApiAccessList(accessVia)
          : getProviderTypes(providerConfig);
      return availableTypes.some((t) => isVideoTargetApiType(t));
    });
    if (healthyTargets.length === 0 && logModelName) {
      logger.warn(`Router: No video-compatible targets found for '${logModelName}'.`);
    }
  }

  // 3.5. Image capability filter
  if (incomingApiType === 'images') {
    const imageTargets = healthyTargets.filter((target) => {
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;

      const providerTypes = getProviderTypes(providerConfig);
      let modelSpecificTypes: ModelProviderConfig['access_via'];
      let modelType: ModelProviderConfig['type'];
      if (!Array.isArray(providerConfig.models) && providerConfig.models) {
        const modelConfig = providerConfig.models[target.model];
        modelSpecificTypes = modelConfig?.access_via;
        modelType = modelConfig?.type;
        if (modelType === 'text' || modelType === 'embeddings') return false;
      }

      const availableTypes =
        modelSpecificTypes && modelSpecificTypes.length > 0
          ? normalizeApiAccessList(modelSpecificTypes)
          : providerTypes;
      const supportsImageProtocol = availableTypes.some((type) => isImageTargetApiType(type));

      return supportsImageProtocol;
    });

    if (imageTargets.length > 0) {
      if (logModelName) {
        logger.info(
          `Router: Filtered to ${imageTargets.length} image-compatible targets (from ${healthyTargets.length} total).`
        );
      }
    } else if (logModelName) {
      logger.warn(`Router: No image-compatible targets found for '${logModelName}'.`);
    }
    healthyTargets = imageTargets;
  }

  // Shared per-target model info lookup: all three capability filters below
  // read the same model-config record (record-form `models` only — array
  // form carries no per-model config).
  const getTargetModelInfo = (target: {
    provider: string;
    model: string;
  }): { accessVia: ModelProviderConfig['access_via']; type: ModelProviderConfig['type'] } => {
    const providerConfig = config.providers[target.provider];
    if (!providerConfig || Array.isArray(providerConfig.models) || !providerConfig.models) {
      return { accessVia: undefined, type: undefined };
    }
    const modelConfig = providerConfig.models[target.model];
    return { accessVia: modelConfig?.access_via, type: modelConfig?.type };
  };

  // A decisions-typed target is decisions-only: it serves a decisions
  // request only when a decisions protocol actually exists (`access_via`
  // entry or provider base URL — `hasDecisionsProtocol`), and never serves
  // anything else. Non-decisions-typed targets return undefined so the
  // caller applies its own rules.
  const decisionsTypedEligibility = (
    target: { provider: string; model: string },
    incomingApiType: string
  ): boolean | undefined => {
    const { accessVia, type } = getTargetModelInfo(target);
    if (type !== 'decisions') return undefined;
    if (incomingApiType !== 'decisions') return false;
    const providerConfig = config.providers[target.provider];
    if (!providerConfig) return false;
    return hasDecisionsProtocol(accessVia, getProviderTypes(providerConfig));
  };

  // 3.6. Decisions capability filter.
  //
  // Decisions requests never fall back to incompatible providers: with no
  // decisions-capable target the candidate list stays empty (strict), so the
  // caller fails instead of mistranslating the payload onto a chat model.
  // Conversely, decisions-only targets (and `decisions` aliases) never serve
  // any other incoming API type. Targets with unconstrained `access_via`
  // keep the existing generic cross-format fallback in both directions —
  // except models explicitly typed `decisions`, which are decisions-only
  // regardless of `access_via` (empty or not).
  if (incomingApiType === 'decisions') {
    const decisionsTargets = healthyTargets.filter((target) => {
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;

      const typedEligibility = decisionsTypedEligibility(target, 'decisions');
      if (typedEligibility !== undefined) return typedEligibility;
      const { accessVia: modelSpecificTypes } = getTargetModelInfo(target);
      const availableTypes =
        modelSpecificTypes && modelSpecificTypes.length > 0
          ? normalizeApiAccessList(modelSpecificTypes)
          : getProviderTypes(providerConfig);
      if (availableTypes.some((type) => isDecisionsTargetApiType(type))) return true;
      // A `decisions` alias with unconstrained targets may serve decisions.
      if ((!modelSpecificTypes || modelSpecificTypes.length === 0) && alias.type === 'decisions') {
        return true;
      }
      return false;
    });

    if (decisionsTargets.length > 0) {
      if (logModelName) {
        logger.info(
          `Router: Filtered to ${decisionsTargets.length} decisions-compatible targets (from ${healthyTargets.length} total).`
        );
      }
    } else if (logModelName) {
      logger.warn(`Router: No decisions-compatible targets found for '${logModelName}'.`);
    }
    healthyTargets = decisionsTargets;
  } else {
    const nonDecisionsTargets = healthyTargets.filter((target) => {
      if (alias.type === 'decisions') return false;
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;

      // A model declared `decisions` serves decisions requests only.
      const { accessVia: modelSpecificTypes, type: modelType } = getTargetModelInfo(target);
      if (modelType === 'decisions') return false;
      const advertised =
        modelSpecificTypes && modelSpecificTypes.length > 0
          ? normalizeApiAccessList(modelSpecificTypes)
          : [];
      // Only constrained decisions-only targets are excluded; unconstrained
      // targets keep the generic cross-format fallback.
      if (advertised.length > 0 && advertised.every((type) => isDecisionsTargetApiType(type))) {
        return false;
      }
      return true;
    });

    healthyTargets = nonDecisionsTargets;
  }

  const findApiCompatibleTargets = (
    targets: (ModelTarget & { provider: string; model: string })[],
    requestedApiType: string
  ): (ModelTarget & { provider: string; model: string })[] => {
    const normalizedIncoming = requestedApiType.toLowerCase();
    return targets.filter((target) => {
      const providerConfig = config.providers[target.provider];
      if (!providerConfig) return false;

      const providerTypes = getProviderTypes(providerConfig);
      const { accessVia: modelSpecificTypes, type: modelType } = getTargetModelInfo(target);
      if (normalizedIncoming === 'images' && (modelType === 'text' || modelType === 'embeddings')) {
        return false;
      }
      const typedEligibility = decisionsTypedEligibility(target, normalizedIncoming);
      if (typedEligibility !== undefined) return typedEligibility;
      const availableTypes =
        modelSpecificTypes && modelSpecificTypes.length > 0
          ? normalizeApiAccessList(modelSpecificTypes)
          : providerTypes;
      if (normalizedIncoming === 'decisions') {
        return availableTypes.some((t) => isDecisionsTargetApiType(t));
      }
      // Decisions-only targets never satisfy other API types, even under
      // `api_match` priority where cross-format fallback otherwise applies.
      if (availableTypes.length > 0 && availableTypes.every((t) => isDecisionsTargetApiType(t))) {
        return false;
      }
      return availableTypes.some(
        (t) =>
          t.toLowerCase() === normalizedIncoming ||
          (normalizedIncoming === 'images' && isImageTargetApiType(t))
      );
    });
  };

  // 4. API match filter
  //
  // Subtype requests (e.g. "responses:lite") prefer targets that advertise
  // the exact subtype, then targets advertising the base API type (e.g.
  // "responses") — Plexus fully translates the subtype's wire extensions
  // (Codex CLI's namespace/custom tools, `additional_tools` input items)
  // via the transform pipeline, so neither is strictly required. If no
  // target advertises either, fall back to all healthy targets rather than
  // excluding the alias entirely; the dispatcher's own per-target API type
  // selection (and full transform pipeline) still handles cross-format
  // translation from there (e.g. to a chat-completions-only target).
  if (incomingApiType && isApiSubtype(incomingApiType)) {
    const exactTargets = findApiCompatibleTargets(healthyTargets, incomingApiType);
    const baseTargets =
      exactTargets.length > 0
        ? []
        : findApiCompatibleTargets(healthyTargets, getApiBaseType(incomingApiType));
    const compatibleTargets =
      exactTargets.length > 0 ? exactTargets : baseTargets.length > 0 ? baseTargets : null;

    if (compatibleTargets) {
      if (logModelName) {
        logger.info(
          `Router: Incoming API subtype '${incomingApiType}' narrowed ${healthyTargets.length} healthy targets to ${compatibleTargets.length} compatible targets` +
            (exactTargets.length === 0
              ? ` (fell back to base type '${getApiBaseType(incomingApiType)}')`
              : '') +
            '.'
        );
      }
      healthyTargets = compatibleTargets;
    } else if (logModelName) {
      logger.info(
        `Router: Incoming API subtype '${incomingApiType}' has no directly compatible targets. Falling back to all healthy targets for cross-format translation.`
      );
    }
  } else if (alias.priority === 'api_match' && incomingApiType) {
    const compatibleTargets = findApiCompatibleTargets(healthyTargets, incomingApiType);

    if (compatibleTargets.length > 0) {
      if (logModelName) {
        logger.info(
          `Router: 'api_match' priority active. Narrowed ${healthyTargets.length} healthy targets to ${compatibleTargets.length} API-compatible targets.`
        );
      }
      healthyTargets = compatibleTargets;
    } else if (logModelName) {
      logger.info(
        `Router: 'api_match' priority active, but no targets support '${incomingApiType}'. Falling back to all healthy targets.`
      );
    }
  }

  // 5. Enrich with modelConfig
  return healthyTargets.map((target) => {
    const providerConfig = config.providers[target.provider];
    let modelConfig = undefined;
    if (providerConfig && !Array.isArray(providerConfig.models) && providerConfig.models) {
      modelConfig = providerConfig.models[target.model];
    }
    return { ...target, route: { modelConfig } };
  });
}

async function selectOrderedTargets(
  selectorType: string,
  enrichedTargets: EnrichedModelTarget[],
  getPromptTokens?: PromptTokenEstimate
): Promise<ModelTarget[]> {
  const selector = SelectorFactory.getSelector(selectorType);
  const ordered: ModelTarget[] = [];
  const remaining: EnrichedModelTarget[] = [...enrichedTargets];

  while (remaining.length > 0) {
    const selected = await selector.select(remaining, getPromptTokens);
    if (!selected) break;
    ordered.push(selected);

    const idx = remaining.findIndex(
      (t) => t.provider === selected.provider && t.model === selected.model
    );
    if (idx >= 0) {
      remaining.splice(idx, 1);
    } else {
      remaining.shift();
    }
  }

  for (const target of remaining) {
    ordered.push(target);
  }

  return ordered;
}

function withVisited(visited: Set<string>, slug: string): Set<string> {
  const next = new Set(visited);
  next.add(slug);
  return next;
}

function dedupeCandidates(candidates: RouteResult[]): RouteResult[] {
  const seen = new Set<string>();
  const result: RouteResult[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.provider}\u0000${candidate.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

async function buildGroupCandidates(
  group: ModelTargetGroup,
  config: ReturnType<typeof getConfig>,
  alias: ModelConfig,
  incomingApiType: string | undefined,
  logModelName: string | undefined,
  canonicalModel: string,
  sessionKey: string | null | undefined,
  visited: Set<string>,
  preview: boolean,
  access?: RouteAccess,
  getPromptTokens?: PromptTokenEstimate
): Promise<RouteResult[]> {
  const concreteTargets = group.targets.filter(
    (target): target is ModelTarget & { provider: string; model: string } => {
      if (target.alias || !target.provider || !target.model || target.enabled === false)
        return false;
      const provider = config.providers[target.provider];
      return (
        !!provider &&
        provider.enabled !== false &&
        (!access || access.allows(target.provider, provider))
      );
    }
  );

  const enriched = await filterGroupTargets(
    concreteTargets,
    config,
    alias,
    incomingApiType,
    logModelName
  );
  const ordered = await selectOrderedTargets(group.selector, enriched, getPromptTokens);

  const results: RouteResult[] = ordered.map((target) => {
    const providerConfig = config.providers[target.provider!];
    let modelConfig = undefined;
    if (providerConfig && !Array.isArray(providerConfig.models) && providerConfig.models) {
      modelConfig = providerConfig.models[target.model!];
    }
    return {
      provider: target.provider!,
      model: target.model!,
      config: providerConfig!,
      modelConfig,
      incomingModelAlias: logModelName,
      canonicalModel,
    };
  });

  // Selector order is authoritative for concrete targets. Alias-ref
  // expansions are appended after the selector-ordered concrete candidates,
  // in their declared relative order. This preserves selector behaviour
  // (cost/random/latency/performance/usage) while making alias-refs act
  // as fallback chains.
  const merged: RouteResult[] = [...results];

  for (const target of group.targets) {
    if (!target.alias) continue;
    if (target.enabled === false) continue;
    if (visited.has(target.alias)) {
      logger.warn(
        `Router: alias-ref cycle detected while expanding '${target.alias}'; skipping to avoid infinite recursion.`
      );
      continue;
    }
    const nested = await Router.resolveCandidates(
      target.alias,
      incomingApiType,
      sessionKey,
      visited,
      preview,
      access,
      getPromptTokens
    );
    // Rewrite metadata to the outer alias so downstream logic (extraBody,
    // advanced behaviors, context limits, vision fallthrough, compaction,
    // sticky sessions) treats the request as the outer alias, not the
    // referenced one.
    for (const candidate of nested) {
      merged.push({
        ...candidate,
        canonicalModel,
        incomingModelAlias: logModelName,
      });
    }
  }

  if (!preview && concreteTargets.length > 0) {
    BackgroundExplorer.getInstance()?.maybeTrigger(
      { ...group, targets: concreteTargets },
      alias.type
    );
  }

  return merged;
}

export class Router {
  /**
   * Splits an `<alias>@<tier>` model name into the bare alias and the service tier.
   *
   * The name is returned unchanged when it is itself an alias (or `additional_aliases` entry),
   * so an alias that legitimately contains `@` keeps working, and when the bare name is not an
   * alias, so unknown models still fail as "not found" under the name the client sent.
   */
  static splitServiceTier(modelName: string): ServiceTierSplit {
    const config = getConfig();
    if (findAlias(config, modelName).alias) return { model: modelName };

    const split = splitServiceTierSuffix(modelName);
    if (!split.serviceTier || !findAlias(config, split.model).alias) return { model: modelName };
    return split;
  }

  static async resolveCandidates(
    modelName: string,
    incomingApiType?: string,
    sessionKey?: string | null,
    visited: Set<string> = new Set(),
    preview = false,
    access?: RouteAccess,
    getPromptTokens?: PromptTokenEstimate
  ): Promise<RouteResult[]> {
    const config = getConfig();

    // Direct target group routing: direct/alias/target_group
    const parsed = tryParseDirectGroup(modelName);
    if (parsed) {
      const { aliasName, groupName } = parsed;
      const { alias, canonicalModel } = findAlias(config, aliasName);

      if (alias?.target_groups) {
        const group = alias.target_groups.find((g) => g.name === groupName);
        if (group) {
          const results = await buildGroupCandidates(
            group,
            config,
            alias,
            incomingApiType,
            modelName,
            canonicalModel,
            sessionKey,
            withVisited(visited, canonicalModel),
            preview,
            access,
            getPromptTokens
          );
          return dedupeCandidates(results);
        }
        // Alias exists but group doesn't → fall through to resolve() which throws 404
        return [];
      }
      // Not an alias with target groups → fall through to resolveDirect
    }

    const { alias, canonicalModel } = findAlias(config, modelName);

    if (!alias || !alias.target_groups || alias.target_groups.length === 0) {
      return [];
    }

    if (visited.has(canonicalModel)) {
      logger.warn(
        `Router: alias-ref cycle detected while expanding '${canonicalModel}'; skipping to avoid infinite recursion.`
      );
      return [];
    }
    const nextVisited = withVisited(visited, canonicalModel);

    const orderedCandidates: RouteResult[] = [];
    const stickyPick =
      alias.sticky_session && sessionKey
        ? StickySessionManager.getInstance().get(
            canonicalModel,
            incomingApiType || 'chat',
            sessionKey
          )
        : null;
    let foundSticky = false;

    for (const group of alias.target_groups) {
      const results = await buildGroupCandidates(
        group,
        config,
        alias,
        incomingApiType,
        modelName,
        canonicalModel,
        sessionKey,
        nextVisited,
        preview,
        access,
        getPromptTokens
      );
      // Promote the first eligible match before flattening loses the group boundary.
      if (stickyPick && !foundSticky) {
        const index = results.findIndex(
          (c) => c.provider === stickyPick.provider && c.model === stickyPick.model
        );
        if (index !== -1) {
          foundSticky = true;
          const global = alias.sticky_session === true;
          if (index > 0 || (global && orderedCandidates.length > 0)) {
            const [picked] = results.splice(index, 1);
            if (global) orderedCandidates.unshift(picked!);
            else results.unshift(picked!);
            logger.info(
              `Router: sticky_session preferred '${stickyPick.provider}/${stickyPick.model}' for alias '${modelName}'.`
            );
          }
        }
      }
      orderedCandidates.push(...results);
    }

    if (stickyPick && !foundSticky) {
      logger.debug(
        `Router: sticky_session pick '${stickyPick.provider}/${stickyPick.model}' for alias '${modelName}' is no longer a healthy candidate; using normal selection.`
      );
    }
    return dedupeCandidates(orderedCandidates);
  }

  static async resolve(
    modelName: string,
    incomingApiType?: string,
    preview = false,
    access?: RouteAccess,
    getPromptTokens?: PromptTokenEstimate
  ): Promise<RouteResult> {
    const config = getConfig();

    // Direct routing bypass
    if (modelName.startsWith('direct/')) {
      const parsed = tryParseDirectGroup(modelName);
      if (parsed) {
        const { aliasName, groupName } = parsed;
        const { alias, canonicalModel } = findAlias(config, aliasName);

        if (alias?.target_groups) {
          const group = alias.target_groups.find((g) => g.name === groupName);
          if (group) {
            if (!group.targets || group.targets.length === 0) {
              throw new RouteSelectionError(
                `No targets configured in group '${groupName}' for alias '${aliasName}'`
              );
            }

            const candidates = await buildGroupCandidates(
              group,
              config,
              alias,
              incomingApiType,
              modelName,
              canonicalModel,
              null,
              withVisited(new Set(), canonicalModel),
              preview,
              access,
              getPromptTokens
            );

            const [target] = dedupeCandidates(candidates);

            if (!target) {
              throw new RouteSelectionError(
                `No healthy targets in group '${groupName}' for alias '${aliasName}'`
              );
            }

            logger.info(
              `Router: Direct group routing to '${target.provider}/${target.model}' from group '${groupName}' of alias '${aliasName}'`
            );

            return target;
          }

          const error = new Error(
            `Direct routing failed: Target group '${groupName}' not found for alias '${aliasName}'`
          ) as any;
          error.routingContext = { statusCode: 404 };
          throw error;
        }

        // alias exists but has no target_groups → not an alias we can group-route.
        // Fall through to resolveDirect (which will likely 404 as an unknown provider/model).
      }

      return Router.resolveDirect(modelName, config, access);
    }

    const { alias, canonicalModel } = findAlias(config, modelName);

    if (alias) {
      const hasConfiguredTargets =
        alias.target_groups &&
        alias.target_groups.some((group) => group.targets && group.targets.length > 0);

      if (!hasConfiguredTargets) {
        throw new RouteSelectionError(`No targets configured for alias '${modelName}'`);
      }

      const visited = withVisited(new Set(), canonicalModel);
      for (const group of alias.target_groups!) {
        const candidates = await buildGroupCandidates(
          group,
          config,
          alias,
          incomingApiType,
          modelName,
          canonicalModel,
          null,
          visited,
          preview,
          access,
          getPromptTokens
        );

        if (candidates.length === 0) continue;

        const deduped = dedupeCandidates(candidates);
        const target = deduped[0]!;

        logger.info(
          `Router: Selected '${target.provider}/${target.model}' using strategy '${group.selector}'.`
        );
        logger.info(
          `Router resolving ${modelName} (canonical: ${canonicalModel}). Target provider: ${target.provider}, Target model: ${target.model}`
        );

        return target;
      }

      throw new RouteSelectionError(`No healthy target selected for alias '${modelName}'`);
    }

    throw new RouteSelectionError(`Model '${modelName}' not found in configuration`, 404);
  }

  private static resolveDirect(
    modelName: string,
    config: PlexusConfig,
    access?: RouteAccess
  ): RouteResult {
    const withoutPrefix = modelName.substring(7);
    const firstSlashIndex = withoutPrefix.indexOf('/');

    if (firstSlashIndex === -1) {
      const error = new Error(
        `Direct routing failed: Invalid format '${modelName}'. Expected 'direct/provider/model'`
      ) as any;
      error.routingContext = { statusCode: 400 };
      throw error;
    }

    const providerId = withoutPrefix.substring(0, firstSlashIndex);
    const providerModel = withoutPrefix.substring(firstSlashIndex + 1);

    const providerConfig = config.providers[providerId];
    if (!providerConfig) {
      const error = new Error(
        `Direct routing failed: Provider '${providerId}' not found in configuration`
      ) as any;
      error.routingContext = { statusCode: 404 };
      throw error;
    }

    if (providerConfig.enabled === false) {
      const error = new Error(`Direct routing failed: Provider '${providerId}' is disabled`) as any;
      error.routingContext = { statusCode: 404 };
      throw error;
    }

    if (access && !access.allows(providerId, providerConfig)) access.assertAuthorized();

    if (providerConfig.maxConcurrency != null) {
      const count = ConcurrencyTracker.getInstance().getProviderCount(providerId);
      if (count >= providerConfig.maxConcurrency) {
        const error = new Error(
          `Direct routing failed: Concurrency limit exceeded for provider '${providerId}'`
        ) as any;
        error.routingContext = { statusCode: 429 };
        throw error;
      }
    }

    let modelConfig = undefined;
    if (!Array.isArray(providerConfig.models) && providerConfig.models) {
      modelConfig = providerConfig.models[providerModel];
    }

    if (modelConfig?.maxConcurrency != null) {
      const count = ConcurrencyTracker.getInstance().getTargetCount(providerId, providerModel);
      if (count >= modelConfig.maxConcurrency) {
        const error = new Error(
          `Direct routing failed: Concurrency limit exceeded for model '${providerId}/${providerModel}'`
        ) as any;
        error.routingContext = { statusCode: 429 };
        throw error;
      }
    }

    logger.info(`Router: Direct routing to '${providerId}/${providerModel}' (bypassing selector)`);

    return {
      provider: providerId,
      model: providerModel,
      config: providerConfig,
      modelConfig,
      incomingModelAlias: modelName,
      canonicalModel: modelName,
    };
  }
}
