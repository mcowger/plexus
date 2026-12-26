/* eslint-disable @typescript-eslint/no-floating-promises */
import { getConfig } from '../../config';
import type {
  UnifiedChatRequest,
  UnifiedChatResponse,
  UnifiedImageGenerationRequest,
  UnifiedImageGenerationResponse,
} from '../../types/unified';
import { logger } from '../../utils/logger';
import { getGlobalStallConfig, resolveStallConfig } from '../../utils/stall';
import { enforceContextLimit } from '../models/enforce-limits';
import { isOAuthAuthenticationError } from '../oauth/oauth-auth-error';
import { isClaudeMaskingApiKeyRoute } from '../oauth/oauth-dispatcher';
import { genericOAuthApiType, nativeOAuthApiType } from '../oauth/oauth-native-request';
import { DebugManager } from '../observability/debug-manager';
import { measureAsync } from '../observability/runtime-metrics';
import { resolveRouteCandidates } from '../routing/route-candidates';
import { StickySessionManager } from '../routing/sticky-session-manager';
import { CooldownManager } from '../runtime/cooldown-manager';
import { admitProvider } from '../runtime/provider-admission';
import { preprocessVisionRequest } from '../vision/vision-request-preprocessor';
import { resolveAdapters } from './adapter-resolver';
import type { RetryAttemptRecord } from './dispatcher-types';
import { bridgeChatToImageGeneration, isImageModelRoute } from './image-model-bridge';
import { isNativeOAuthRoute, type RequestPayload } from './request-payload-builder';
import { attachProviderRoutingContext, executeStandardAttempt } from './standard-attempt-request';
import { TransformerFactory } from './transformer-factory';
import type { ResolveTimeoutMs } from './upstream-execution';

export type StallOverrides = {
  stallTtfbMs?: number | null;
  stallTtfbBytes?: number | null;
  stallMinBps?: number | null;
  stallWindowMs?: number | null;
  stallGracePeriodMs?: number | null;
};

/** Operations supplied by the public Dispatcher facade. */
export interface RequestManagerHost {
  appendFailureAttempt(...args: any[]): void;
  appendSkippedAttempt(...args: any[]): void;
  appendSuccessAttempt(...args: any[]): void;
  attachAttemptMetadata(...args: any[]): void;
  buildAllTargetsFailedError(...args: any[]): Error;
  buildCancelledError(...args: any[]): Error;
  buildRequestUrl(...args: any[]): string;
  buildTimeoutError(...args: any[]): Error;
  createAttemptTimeout(...args: any[]): any;
  /** Image pipeline entry point, used by the image-model auto-bridge. */
  dispatchImageGenerations(
    request: UnifiedImageGenerationRequest,
    signal?: AbortSignal,
    resolveTimeoutMs?: ResolveTimeoutMs
  ): Promise<UnifiedImageGenerationResponse>;
  emitRoutingUpdate(...args: any[]): void;
  executeProviderRequest(...args: any[]): Promise<Response>;
  formatFailureReason(...args: any[]): string;
  getUsageStorage(): any;
  handleNonStreamingResponse(...args: any[]): Promise<UnifiedChatResponse>;
  handleProviderError(...args: any[]): Promise<never>;
  handleStreamingResponse(...args: any[]): UnifiedChatResponse;
  isPiAiRoute(...args: any[]): boolean;
  isRetryableNetworkError(...args: any[]): boolean;
  isRetryableStatus(...args: any[]): boolean;
  probeStreamingStart(...args: any[]): Promise<any>;
  recordAttemptMetric(...args: any[]): Promise<void>;
  recordStickySession(...args: any[]): void;
  saveIntermediateError(...args: any[]): void;
  selectTargetApiType(...args: any[]): { targetApiType?: string; selectionReason: string };
  setupHeaders(...args: any[]): Record<string, string>;
  transformRequestPayload(...args: any[]): Promise<RequestPayload>;
}

export class RequestManager {
  constructor(private readonly host: RequestManagerHost) {}

  async dispatch(
    request: UnifiedChatRequest,
    signal?: AbortSignal,
    resolveTimeoutMs?: ResolveTimeoutMs,
    addStallConfig?: (providerOverrides: {
      stallTtfbMs?: number | null;
      stallTtfbBytes?: number | null;
      stallMinBps?: number | null;
      stallWindowMs?: number | null;
      stallGracePeriodMs?: number | null;
    }) => void
  ): Promise<UnifiedChatResponse> {
    const host = this.host;
    const config = getConfig();
    const failover = config.failover;
    const failoverEnabled = failover?.enabled !== false;

    // 1. Resolve the ordered candidate list.
    const sessionKey = StickySessionManager.computeSessionKey(request);
    const retryHistory: RetryAttemptRecord[] = [];
    const candidates = await resolveRouteCandidates(
      request,
      retryHistory,
      sessionKey,
      host.appendSkippedAttempt.bind(host)
    );

    // A chat-shaped request that names an IMAGE model is served through the
    // image pipeline instead (see image-model-bridge.ts). This sits here —
    // after candidate resolution, before the per-target loop — because
    // detection needs resolved candidates (aliases, `direct/`, key policy,
    // quota already applied) and nothing target-specific has run yet.
    if (isImageModelRoute(request, candidates, config)) {
      return bridgeChatToImageGeneration(request, candidates, host, signal, resolveTimeoutMs);
    }

    const targets = failoverEnabled ? candidates : [candidates[0]!];
    const attemptedProviders: string[] = [];
    let lastError: any = null;

    for (let i = 0; i < targets.length; i++) {
      if (signal?.aborted) throw host.buildCancelledError(signal);
      let currentRequest = { ...request };
      const route = targets[i]!;
      const apiSelection = host.selectTargetApiType(route, currentRequest.incomingApiType);
      if (!apiSelection.targetApiType) {
        const reason = apiSelection.selectionReason;
        logger.info(`Skipping ${route.provider}/${route.model} - ${reason}`);
        lastError = new Error(reason);
        host.appendSkippedAttempt(retryHistory, route, reason, currentRequest.incomingApiType);
        continue;
      }
      const { targetApiType, selectionReason } = apiSelection;
      const attemptTimeout = host.createAttemptTimeout(
        signal,
        route.config.timeoutMs,
        resolveTimeoutMs
      );

      // Vision preprocessing happens before context validation and provider admission.
      currentRequest = await preprocessVisionRequest(
        currentRequest,
        route,
        config,
        host.getUsageStorage()
      );

      const aliasConfig = route.canonicalModel ? config.models?.[route.canonicalModel] : undefined;
      // Context validation must happen before a concurrency slot is acquired.
      if (aliasConfig?.enforce_limits && route.canonicalModel) {
        enforceContextLimit(currentRequest, aliasConfig, route.canonicalModel);
      }

      const admission = await admitProvider(route);
      if (!admission.admitted) {
        attemptTimeout.cleanup();
        logger.warn(
          `Skipping ${route.provider}/${route.model} - ${admission.reason.replace(`Provider ${route.provider}/${route.model} `, '')}`
        );
        lastError = new Error(admission.reason);
        host.appendSkippedAttempt(retryHistory, route, admission.reason);
        continue;
      }

      attemptedProviders.push(`${route.provider}/${route.model}`);
      const doRelease = admission.release;
      // Post-adapter model for this target; set only after transformRequestPayload
      // succeeds. Left undefined when transformation fails before a dispatchable
      // payload exists, so failure entries never claim an upstream model.
      let completedUpstreamModel: string | undefined;
      let attemptedApiType = targetApiType;

      host.emitRoutingUpdate(currentRequest.requestId, route);

      try {
        // Determine Target API Type (synthetic 'oauth' below is a config
        // placeholder, not the wire protocol — the info log happens after
        // effectiveApiType resolution so it reports the real type).

        // 2. Get Transformer
        // ALL OAuth routes now run through the STANDARD path via the native
        // OAuth builders (Anthropic/Codex/Copilot) or the generic OAuth
        // builder (every other pi-ai OAuth provider — see
        // oauth-native-request.ts) — there is no pi-ai `oauth` executor
        // anymore. An OAuth route's wire API is its real upstream protocol
        // (e.g. Anthropic 'messages', Codex 'responses', Copilot per-model,
        // or whatever pi-ai's own catalog declares for a generic provider's
        // model), NOT the synthetic 'oauth' type getProviderTypes() reports
        // for an `oauth://` URL. Using the real type selects the correct
        // transformer AND lets same-format requests use pass-through;
        // masking/fingerprint (native) or auth/URL swap (generic) is layered
        // on in buildRequestPayload.
        const nativeOAuth = isNativeOAuthRoute(route, targetApiType);
        const genericOAuth =
          !nativeOAuth &&
          !isClaudeMaskingApiKeyRoute(route, targetApiType) &&
          host.isPiAiRoute(route, targetApiType);
        // Claude-masking API-key routes are Anthropic Messages by construction
        // and carry NO oauth_provider, so the slug fallback below would hand an
        // arbitrary provider name to the native-OAuth mapping: a provider
        // unluckily named 'openai-codex' or 'github-copilot' would resolve to
        // 'responses' / Copilot's per-model wire type and break the route.
        // Resolve them explicitly instead.
        let effectiveApiType: string;
        if (isClaudeMaskingApiKeyRoute(route, targetApiType)) {
          effectiveApiType = 'messages';
        } else if (nativeOAuth) {
          effectiveApiType =
            nativeOAuthApiType(route.config.oauth_provider || route.provider, route.model) ??
            'messages';
        } else if (genericOAuth) {
          const provider = route.config.oauth_provider || route.provider;
          const resolved = genericOAuthApiType(provider, route.model);
          if (!resolved) {
            throw new Error(
              `OAuth provider '${provider}' model '${route.model}' has no known wire API for ` +
                `dispatch. Check that this provider's catalog has a model with a supported API.`
            );
          }
          effectiveApiType = resolved;
        } else {
          effectiveApiType = targetApiType;
        }
        attemptedApiType = effectiveApiType;
        // Log the resolved wire type, not the synthetic 'oauth' placeholder:
        // for OAuth routes selectTargetApiType can only report e.g.
        // "incoming type 'responses' not supported, defaulted to 'oauth'"
        // even when the resolved wire type matches incoming exactly (the
        // follow-up "Dispatching ... responses <-> responses" line then
        // contradicts it). Derive an accurate reason here instead.
        let effectiveReason = selectionReason;
        if (effectiveApiType !== targetApiType) {
          const incoming = currentRequest.incomingApiType?.toLowerCase();
          if (incoming && incoming === effectiveApiType.toLowerCase()) {
            effectiveReason = `matched incoming request type '${incoming}' via OAuth wire type`;
          } else if (incoming) {
            effectiveReason = `OAuth wire type '${effectiveApiType}' (incoming '${incoming}' will be translated)`;
          } else {
            effectiveReason = `OAuth wire type '${effectiveApiType}'`;
          }
        }
        // A plain incoming match is routine (the follow-up "Dispatching ..."
        // line already reports the outcome), so it goes to debug. Anything
        // the operator might need to notice — an OAuth placeholder resolved
        // to a wire type, a default, or a cross-format translation — stays
        // at info.
        const isRoutineMatch =
          effectiveApiType === targetApiType && selectionReason.startsWith('matched incoming');
        const selectionMessage = `Dispatcher: Selected API type '${effectiveApiType}' for model '${route.model}'. Reason: ${effectiveReason}`;
        if (isRoutineMatch) {
          logger.debug(selectionMessage);
        } else {
          logger.info(selectionMessage);
        }
        const transformer = TransformerFactory.getTransformer(effectiveApiType);

        // 3. Transform Request
        const requestWithTargetModel = { ...currentRequest, model: route.model };

        // Resolve adapters for this specific provider+model combination
        const adapters = resolveAdapters(route, effectiveApiType, currentRequest.incomingApiType);

        const transformed: RequestPayload = await measureAsync('request_transform', () =>
          host.transformRequestPayload(
            requestWithTargetModel,
            route,
            transformer,
            effectiveApiType,
            adapters
          )
        );
        const { payload: providerPayload, bypassTransformation } = transformed;
        // Capture transformed request
        if (currentRequest.requestId) {
          DebugManager.getInstance().addTransformedRequest(
            currentRequest.requestId,
            providerPayload
          );
        }
        completedUpstreamModel =
          typeof providerPayload?.model === 'string' && providerPayload.model.length > 0
            ? providerPayload.model
            : route.model;

        // Wire per-provider stall detection overrides. Always call addStallConfig
        // so the StallInspector is reset on each failover iteration — even when
        // the current provider has no overrides, this clears a previous provider's
        // overrides from the inspector.
        if (addStallConfig) {
          const providerStallOverrides: Parameters<typeof addStallConfig>[0] = {};
          if (route.config.stallTtfbMs !== undefined)
            providerStallOverrides.stallTtfbMs = route.config.stallTtfbMs;
          if (route.config.stallTtfbBytes !== undefined)
            providerStallOverrides.stallTtfbBytes = route.config.stallTtfbBytes;
          if (route.config.stallMinBps !== undefined)
            providerStallOverrides.stallMinBps = route.config.stallMinBps;
          if (route.config.stallWindowMs !== undefined)
            providerStallOverrides.stallWindowMs = route.config.stallWindowMs;
          if (route.config.stallGracePeriodMs !== undefined)
            providerStallOverrides.stallGracePeriodMs = route.config.stallGracePeriodMs;
          logger.debug(
            `Dispatcher: provider stall overrides for ${route.provider}: ${JSON.stringify(providerStallOverrides)}, ` +
              `route.config stall fields: stallTtfbMs=${route.config.stallTtfbMs}, stallMinBps=${route.config.stallMinBps}`
          );
          addStallConfig(providerStallOverrides);
        }

        // Resolve stall config BEFORE the dispatch so we can wrap fetch+probe
        // in a TTFB timeout. This is critical because fetch() itself may block
        // for a long time waiting for HTTP response headers — the TTFB timeout
        // must cover this "headers phase" too, not just the body reading.
        // This applies to BOTH OAuth and non-OAuth routes.
        let effectiveStallConfig = resolveStallConfig(getGlobalStallConfig(), {
          stallTtfbMs: route.config.stallTtfbMs,
          stallTtfbBytes: route.config.stallTtfbBytes,
          stallMinBps: route.config.stallMinBps,
          stallWindowMs: route.config.stallWindowMs,
          stallGracePeriodMs: route.config.stallGracePeriodMs,
        });

        logger.debug(
          `Dispatcher: effectiveStallConfig for ${route.provider}: ${JSON.stringify(effectiveStallConfig)}, ` +
            `route.config.stallTtfbMs=${route.config.stallTtfbMs}, route.config.stallMinBps=${route.config.stallMinBps}`
        );

        const result = await executeStandardAttempt({
          host,
          providerPayload,
          upstreamModel: completedUpstreamModel,
          request: currentRequest,
          requestWithTargetModel,
          route,
          targetApiType: effectiveApiType,
          transformer,
          bypassTransformation,
          adapters,
          signal,
          stallConfig: effectiveStallConfig,
          attemptTimeout,
          failoverEnabled,
          hasNextTarget: i < targets.length - 1,
          retryableStatusCodes: failover?.retryableStatusCodes || [],
          retryableErrors: failover?.retryableErrors || [],
          retryHistory,
          attemptedProviders,
          sessionKey,
          release: doRelease,
        });
        if (result.outcome === 'retry') {
          lastError = result.error;
          continue;
        }
        return result.response;
      } catch (error: any) {
        // An account-level credential failure says nothing about this model, even
        // if the attempt timer also expired while credentials were resolving.
        const isOAuthAuthError = isOAuthAuthenticationError(error);
        const effectiveError =
          !isOAuthAuthError && attemptTimeout.isTimedOut() ? host.buildTimeoutError() : error;
        // A timeout rebuilds the error object; carry the capture the dispatch
        // boundary already attached across so the usage record still reflects
        // the final attempted request. Never reconstruct it from the payload
        // or headers here — those can be stale after a strip retry or an
        // OAuth header rebuild.
        if (effectiveError !== error && error?.routingContext) {
          const { requestedServiceTier, requestedServiceTierRaw } = error.routingContext;
          if (requestedServiceTier !== undefined || requestedServiceTierRaw !== undefined) {
            effectiveError.routingContext = {
              ...(effectiveError.routingContext || {}),
              requestedServiceTier,
              requestedServiceTierRaw,
            };
          }
        }
        // Network/transport errors and synthesized timeout errors have no
        // provider response context of their own. Attach the attempted
        // target so persisted error details identify the failing provider.
        attachProviderRoutingContext(
          effectiveError,
          route,
          attemptedApiType,
          completedUpstreamModel
        );
        lastError = effectiveError;
        attemptTimeout.cleanup();
        doRelease();

        // If the client disconnected (abort signal), don't treat this as a
        // retryable error — throw a proper client_disconnected error so the
        // route handler records it as cancelled, not as an inference error.
        if (signal?.aborted) throw host.buildCancelledError(signal);

        // If the error came from handleProviderError, it already called markProviderFailure.
        // Only call it here for network/transport errors that have no HTTP status code.
        const isHttpError = effectiveError?.routingContext?.statusCode !== undefined;
        const isUpstreamTimeout = effectiveError?.routingContext?.code === 'upstream_timeout';

        if (!isOAuthAuthError && (!isHttpError || isUpstreamTimeout)) {
          // Pure network/transport error — mark the provider as failed
          if (effectiveError.message?.includes('stalled')) {
            CooldownManager.getInstance().markProviderStallFailure(
              route.provider,
              route.model,
              host.formatFailureReason(effectiveError)
            );
          } else {
            CooldownManager.getInstance().markProviderFailure(
              route.provider,
              route.model,
              undefined,
              host.formatFailureReason(effectiveError)
            );
          }
        }
        if (!isOAuthAuthError) {
          await host.recordAttemptMetric(route, currentRequest.requestId, false, {
            isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
            isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
            visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
          });
        }

        const canRetryNetwork =
          failoverEnabled &&
          i < targets.length - 1 &&
          (isOAuthAuthError ||
            isUpstreamTimeout ||
            host.isRetryableNetworkError(effectiveError, failover?.retryableErrors || []) ||
            effectiveError.message?.includes('stalled'));

        host.appendFailureAttempt(
          retryHistory,
          route,
          effectiveError,
          undefined,
          canRetryNetwork,
          completedUpstreamModel
        );

        if (canRetryNetwork) {
          host.saveIntermediateError(
            currentRequest.requestId,
            effectiveError?.routingContext?.targetApiType || 'chat',
            effectiveError
          );
          logger.warn(
            `Failover: retrying after network/transport error from ${route.provider}/${route.model}: ${effectiveError.message}`
          );
          continue;
        }

        throw host.buildAllTargetsFailedError(lastError, attemptedProviders, retryHistory);
      }
    }

    throw host.buildAllTargetsFailedError(lastError, attemptedProviders, retryHistory);
  }
}
