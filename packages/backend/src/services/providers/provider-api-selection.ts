import { getProviderTypes, isOAuthPlaceholderUrl } from '../../config';
import {
  getApiBaseType,
  getApiSubtype,
  isApiSubtype,
  isDecisionsTargetApiType,
  isImageTargetApiType,
  isVideoTargetApiType,
  normalizeApiAccessList,
} from '../../utils/api-format';
import { logger } from '../../utils/logger';
import type { RouteResult } from '../routing/router';

/**
 * Request-level API types (e.g. embeddings, transcriptions) share base URLs
 * with their provider-level counterparts (e.g. chat, gemini). This map defines
 * which provider-level URL keys to try when no exact or default URL is configured.
 */
const API_TYPE_ALIASES: Record<string, string[]> = {
  completions: ['completions', 'chat', 'gemini'],
  embeddings: ['chat', 'gemini'],
  transcriptions: ['chat', 'gemini'],
  speech: ['chat', 'gemini'],
  'openai-images': ['chat', 'gemini'],
};

const TEXT_API_BASE_TYPES: Record<string, true> = {
  chat: true,
  messages: true,
  responses: true,
  gemini: true,
  completions: true,
  ollama: true,
};
const NON_TEXT_API_BASE_TYPES: Record<string, true> = {
  transcriptions: true,
  speech: true,
  embeddings: true,
};

function stripTrailingApiVersion(url: string): string {
  return url.replace(/\/(v\d+beta\d*)$/i, '');
}

export function getApiMetadata(metadata: Record<string, any>): Record<string, any> {
  const { plexus_metadata: _stripped, ...apiMetadata } = metadata || {};
  return apiMetadata;
}

/**
 * Picks the video protocol for a `videos` / `videos:<subtype>` request. The model's
 * declared video type wins; otherwise the provider must expose exactly one video key.
 * Zero or several candidates yield no target so the caller skips it.
 */
function selectVideoTargetApiType(
  route: RouteResult,
  incoming: string,
  providerTypes: string[]
): { targetApiType?: string; selectionReason: string } {
  // The `:<dialect>` subtype only shapes the client request; any video protocol can serve it.
  const declared = normalizeApiAccessList(route.modelConfig?.access_via).filter(
    isVideoTargetApiType
  );
  if (declared.length === 1) {
    return {
      targetApiType: declared[0],
      selectionReason: `model declared video type '${declared[0]}'`,
    };
  }
  if (declared.length > 1) {
    return {
      targetApiType: undefined,
      selectionReason: `model declares several video types for '${incoming}'`,
    };
  }

  const providerVideo = providerTypes.filter(isVideoTargetApiType);
  if (providerVideo.length === 1) {
    return {
      targetApiType: providerVideo[0],
      selectionReason: `provider's single video type '${providerVideo[0]}'`,
    };
  }
  return {
    targetApiType: undefined,
    selectionReason:
      providerVideo.length === 0
        ? `no video type available for incoming type '${incoming}'`
        : `provider declares several video types for '${incoming}'`,
  };
}

/**
 * Resolves the video base URL by exact `api_base_url` key (e.g. `wokey-videos`). Unlike
 * the generic resolver there is no default or first-key fallback, so a video job never
 * reaches a text endpoint.
 */
export function resolveVideoProviderBaseUrl(route: RouteResult, targetApiType: string): string {
  const configured = route.config.api_base_url;
  const rawBaseUrl =
    typeof configured === 'string'
      ? configured
      : (configured?.[targetApiType.toLowerCase()] ?? configured?.[getApiBaseType(targetApiType)]);
  if (!rawBaseUrl) {
    throw new Error(
      `No base URL configured for video api type '${targetApiType}' on provider '${route.provider}'.`
    );
  }
  if (isOAuthPlaceholderUrl(rawBaseUrl)) {
    throw new Error(
      `Provider '${route.provider}' has only the 'oauth://' placeholder for video api type '${targetApiType}'.`
    );
  }
  return rawBaseUrl.replace(/\/$/, '');
}

/**
 * Determines which API type to use based on configuration and incoming request type
 * @returns Selected API type and human-readable reason for selection
 */
export function selectTargetApiType(
  route: RouteResult,
  incomingApiType?: string
): { targetApiType?: string; selectionReason: string } {
  const providerTypes = getProviderTypes(route.config);

  // Check if model specific access_via is defined
  const modelSpecificTypes = route.modelConfig?.access_via;

  // The available types for this specific routing
  // If model specific types are defined and not empty, use them. Otherwise fallback to provider types.
  // A `decisions`-typed model is decisions-only regardless of `access_via`
  // (which is irrelevant for that type), so its provider types stay in
  // scope for finding the System One protocol — otherwise a stale or
  // mis-scoped `access_via` (e.g. ['chat']) would break protocol selection
  // after routing already admitted the target. An explicit decisions
  // advertisement in `access_via` is still honoured (it may carry subtypes).
  const isDecisionsTypedModel = route.modelConfig?.type === 'decisions';
  const normalizedModelTypes = modelSpecificTypes ? normalizeApiAccessList(modelSpecificTypes) : [];
  let availableTypes: string[];
  if (isDecisionsTypedModel) {
    // Only look at the model's list when it actually advertises a decisions
    // protocol; otherwise fall back to the provider types so protocol
    // selection stays possible.
    availableTypes = normalizedModelTypes.some((t) => isDecisionsTargetApiType(t))
      ? normalizedModelTypes
      : providerTypes;
  } else if (modelSpecificTypes && modelSpecificTypes.length > 0) {
    availableTypes = normalizedModelTypes;
  } else {
    availableTypes = providerTypes;
  }

  // Video jobs resolve only to a video protocol and never fall through to text.
  const incoming = incomingApiType?.toLowerCase();
  if (incoming && getApiBaseType(incoming) === 'videos') {
    return selectVideoTargetApiType(route, incoming, providerTypes);
  }
  // Video endpoints only serve `videos` requests; no other request may pick one.
  const nonVideoTypes = availableTypes.filter((t: string) => !isVideoTargetApiType(t));
  if (availableTypes.length > 0 && nonVideoTypes.length === 0) {
    return {
      targetApiType: undefined,
      selectionReason: `no non-video protocol available for incoming type '${incomingApiType ?? 'default'}'`,
    };
  }
  availableTypes = nonVideoTypes;

  // Text requests may only use a text protocol: provider URL maps can also
  // list image-only, audio, embedding or decisions endpoints, and their key
  // order must not decide where a chat-style payload is sent. A target with
  // no text protocol returns no type so failover skips it.
  if (incomingApiType && TEXT_API_BASE_TYPES[getApiBaseType(incomingApiType.toLowerCase())]) {
    const textTypes = availableTypes.filter((t: string) => {
      const base = getApiBaseType(t.toLowerCase());
      return (
        TEXT_API_BASE_TYPES[base] ||
        !(
          NON_TEXT_API_BASE_TYPES[base] ||
          isDecisionsTargetApiType(base) ||
          isImageTargetApiType(base)
        )
      );
    });
    if (availableTypes.length > 0 && textTypes.length === 0) {
      return {
        targetApiType: undefined,
        selectionReason: `no text protocol available for incoming type '${incomingApiType}'`,
      };
    }
    availableTypes = textTypes;
  }

  let targetApiType = availableTypes[0]; // Default to first one

  // Decisions requests prefer the explicitly decisions-capable protocol even
  // when the target also advertises other protocols (e.g. a shared
  // OpenRouter provider): the Decisions payload is only valid on the
  // System One endpoint, so defaulting to the first available type could
  // send it to a chat base URL.
  if (incomingApiType && incomingApiType.toLowerCase() === 'decisions') {
    const decisionsMatch = availableTypes.find((t: string) => isDecisionsTargetApiType(t));
    if (decisionsMatch) {
      return {
        targetApiType: decisionsMatch,
        selectionReason: `matched incoming request type 'decisions'`,
      };
    }
  }

  if (!targetApiType) {
    throw new Error(
      `No available API type found for provider '${route.provider}' and model '${route.model}'. Check configuration.`
    );
  }
  let selectionReason = 'default (first available)';

  // Try to match incoming
  if (incomingApiType) {
    const incoming = incomingApiType.toLowerCase();
    // Case-insensitive match
    const match = availableTypes.find(
      (t: string) =>
        t.toLowerCase() === incoming || (incoming === 'images' && isImageTargetApiType(t))
    );
    if (match) {
      targetApiType = match;
      selectionReason = `matched incoming request type '${incoming}'`;
    } else if (isApiSubtype(incoming)) {
      // No exact subtype match (e.g. "responses:lite"): Plexus fully
      // translates the subtype's wire extensions via the transform
      // pipeline, so a target advertising only the base type (e.g.
      // "responses") is still usable as a fallback. If the target
      // doesn't even support the base type, fall through to the
      // default (first available) type — the transform pipeline
      // handles cross-format translation (e.g. to chat completions)
      // the same way it would for any other incoming type.
      const baseType = getApiBaseType(incoming);
      const baseMatch = availableTypes.find((t: string) => t.toLowerCase() === baseType);
      if (baseMatch) {
        targetApiType = baseMatch;
        selectionReason = `incoming API subtype '${incoming}' not directly supported, fell back to base type '${baseType}'`;
      } else {
        selectionReason = `incoming API subtype '${incoming}' not supported, defaulted to '${targetApiType}'`;
      }
    } else {
      selectionReason = `incoming type '${incoming}' not supported, defaulted to '${targetApiType}'`;
    }
  }

  return { targetApiType, selectionReason };
}

/**
 * Resolves the provider base URL from configuration, handling both string and record formats
 * @returns Normalized base URL without trailing slash
 */
export function resolveImageProviderBaseUrl(route: RouteResult, targetApiType: string): string {
  if (!route.config.api_base_url || typeof route.config.api_base_url === 'string') {
    return resolveProviderBaseUrl(route, targetApiType);
  }

  const urlMap = route.config.api_base_url as Record<string, string>;
  const isOpenAiCompatibleTarget = ['chat', 'completions', 'openai'].includes(
    getApiBaseType(targetApiType)
  );

  if (isOpenAiCompatibleTarget && urlMap['openai-images']) {
    return resolveProviderBaseUrl(route, 'openai-images');
  }
  return resolveProviderBaseUrl(route, targetApiType);
}

/**
 * Resolves the configured base URL verbatim, including the `oauth://`
 * placeholder. Only predicates (e.g. "is this a Gemini endpoint?") should use
 * this; anything that dispatches must go through `resolveProviderBaseUrl`.
 */
function resolveConfiguredBaseUrl(route: RouteResult, targetApiType: string): string {
  let rawBaseUrl: string;

  if (!route.config.api_base_url || typeof route.config.api_base_url === 'string') {
    rawBaseUrl = route.config.api_base_url || '';
    if (!rawBaseUrl) {
      throw new Error(`No base URL configured for api type '${targetApiType}'.`);
    }
  } else {
    // It's a record/map
    const urlMap = route.config.api_base_url;
    const typeKey = targetApiType.toLowerCase();
    // Check exact match first, then fallback to just looking for keys that might match?
    // Actually the config keys should probably match the api types (chat, messages, etc)
    const specificUrl = urlMap[typeKey] || urlMap[getApiBaseType(typeKey)];
    const defaultUrl = urlMap['default'];

    if (specificUrl) {
      rawBaseUrl = specificUrl;
      logger.debug(`Dispatcher: Using specific base URL for '${targetApiType}'.`);
    } else if (defaultUrl) {
      rawBaseUrl = defaultUrl;
      logger.debug(`Dispatcher: Using default base URL.`);
    } else {
      // Resolve via API_TYPE_ALIASES before falling back to the first key.
      const aliases = API_TYPE_ALIASES[typeKey];
      const aliasKey = aliases?.find((a) => urlMap[a]);

      if (aliasKey) {
        rawBaseUrl = urlMap[aliasKey]!;
        logger.debug(`Dispatcher: Using '${aliasKey}' base URL for api type '${targetApiType}'.`);
      } else {
        const firstKey = Object.keys(urlMap)[0];

        if (firstKey) {
          const firstUrl = urlMap[firstKey];
          if (firstUrl) {
            rawBaseUrl = firstUrl;
            logger.warn(
              `No specific base URL found for api type '${targetApiType}'. using '${firstKey}' as fallback.`
            );
          } else {
            throw new Error(
              `No base URL configured for api type '${targetApiType}' and no default found.`
            );
          }
        } else {
          throw new Error(
            `No base URL configured for api type '${targetApiType}' and no default found.`
          );
        }
      }
    }
  }

  // Return the placeholder verbatim: normalizing would turn `oauth://` into
  // `oauth:/` and hide it from the dispatch guard below.
  if (isOAuthPlaceholderUrl(rawBaseUrl)) {
    return rawBaseUrl;
  }

  // Ensure api_base_url doesn't end with slash and strip trailing /v1beta if present
  // (the transformer adds its own /v1beta path segment)
  return stripTrailingApiVersion(rawBaseUrl.replace(/\/$/, ''));
}

export function resolveProviderBaseUrl(route: RouteResult, targetApiType: string): string {
  const configuredUrl = resolveConfiguredBaseUrl(route, targetApiType);

  // `oauth://` is a configuration placeholder, never a dispatchable endpoint:
  // OAuth routes resolve their real upstream URL during payload preparation and
  // never reach here. Fail loudly rather than handing the placeholder to fetch.
  if (isOAuthPlaceholderUrl(configuredUrl)) {
    throw new Error(
      `Provider '${route.provider}' resolved the placeholder base URL 'oauth://' for api type '${targetApiType}'. ` +
        'OAuth providers must be dispatched through the OAuth path, which resolves the real upstream URL.'
    );
  }

  return configuredUrl;
}

/**
 * Converts reasoning field to thinkingConfig for Gemini API.
 * Gemini's OpenAI-compatible endpoint doesn't support 'reasoning' at top level,
 * so we map request.reasoning.effort to generationConfig.thinkingConfig instead.
 */
export function applyGeminiThinkingConfig(
  route: RouteResult,
  targetApiType: string,
  payload: any
): any {
  // A predicate, not a dispatch: OAuth routes legitimately reach here with the
  // `oauth://` placeholder still configured, so resolve it without the guard.
  const baseUrl = resolveConfiguredBaseUrl(route, targetApiType).toLowerCase();
  const isGemini = baseUrl.includes('generativelanguage.googleapis.com');
  const enabled = route.config.geminiThinkingEnabled === true;

  // Gemini's OpenAI-compatible endpoint doesn't support 'reasoning' at top level
  // Always strip it, and if enabled, map reasoning.effort to thinkingConfig
  if (isGemini && payload.reasoning && enabled) {
    const { reasoning, ...restPayload } = payload;
    const result: any = { ...restPayload };

    // Map reasoning.effort to Gemini's thinkingLevel
    // OpenAI ThinkLevel: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
    // Gemini ThinkingLevel: 'low' | 'medium' | 'high'
    const effort = reasoning?.effort;
    if (effort && effort !== 'none' && effort !== 'minimal') {
      let thinkingLevel: 'low' | 'medium' | 'high';
      if (effort === 'low') {
        thinkingLevel = 'low';
      } else if (effort === 'medium') {
        thinkingLevel = 'medium';
      } else {
        // 'high' or 'xhigh' map to 'high'
        thinkingLevel = 'high';
      }

      result.generationConfig = {
        ...payload.generationConfig,
        thinkingConfig: {
          thinkingLevel,
        },
      };
    }

    return result;
  } else if (isGemini && payload.reasoning) {
    // Config not enabled but have reasoning - just strip it
    const { reasoning: _, ...restPayload } = payload;
    return restPayload;
  }

  return payload;
}
