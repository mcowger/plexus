/* eslint-disable @typescript-eslint/no-floating-promises */
import type { ResolvedAdapter } from '../../types/provider-adapter';
import type { UnifiedChatRequest, UnifiedChatResponse } from '../../types/unified';
import { getApiBaseType } from '../../utils/api-format';
import { logger } from '../../utils/logger';
import type { StallConfig } from '../inspectors/stall-inspector';
import { isOAuthRoute } from '../oauth/oauth-dispatcher';
import type { RouteResult } from '../routing/router';
import { CooldownManager } from '../runtime/cooldown-manager';
import { resolveStickyCacheTtlMs } from './cache-retention';
import {
  createAdvisorResultStripState,
  createEncryptedReasoningStripState,
  createLiteToolStripState,
  createStrictToolSchemaStripState,
  createThinkingSignatureStripState,
  createUnsupportedParamStripState,
  deleteDottedPath,
  MAX_ADVISOR_RESULT_STRIP_RETRIES,
  MAX_ENCRYPTED_REASONING_STRIP_RETRIES,
  MAX_LITE_TOOL_STRIP_RETRIES,
  MAX_STRICT_TOOL_SCHEMA_STRIP_RETRIES,
  MAX_THINKING_SIGNATURE_STRIP_RETRIES,
  MAX_UNSUPPORTED_PARAM_STRIP_RETRIES,
  planAdvisorResultStrip,
  planEncryptedReasoningStrip,
  planLiteToolStrip,
  planStrictToolSchemaStrip,
  planThinkingSignatureStrip,
  planUnsupportedParamStrip,
  recordRejectedEncryptedReasoning,
  refundAdvisorResultStrip,
  refundEncryptedReasoningStrip,
  refundStrictToolSchemaStrip,
  refundThinkingSignatureStrip,
  relaxForcedToolChoice,
  stripAdvisorResultBlocks,
  stripEncryptedReasoningItems,
  stripLiteUnsupportedTools,
  stripOptionalToolSchemaProperties,
  stripPreviouslyRejectedEncryptedReasoning,
  stripThinkingSignatureBlocks,
} from './dispatcher-auto-compat';
import type { RetryAttemptRecord } from './dispatcher-types';
import { EMPTY_COMPLETION_REASON, isEmptyUnifiedResponse } from './empty-completion';
import { readProviderErrorBody } from './error-body';
import type { RequestManagerHost } from './request-manager';
import { applyAutoAnthropicBetas, refreshOAuthRoute } from './request-payload-builder';
import { extractRequestedServiceTier, type ServiceTierCapture } from './service-tier-metadata';

function attachRequestedServiceTier(
  response: UnifiedChatResponse,
  payload: any,
  headers: Record<string, string>,
  apiBaseType: string
): void {
  const capture = extractRequestedServiceTier(payload, headers, apiBaseType);
  if (!capture.raw) return;
  (response as any).plexus = {
    ...((response as any).plexus || {}),
    requestedServiceTier: capture.tier,
    requestedServiceTierRaw: capture.raw,
  };
}

/**
 * Records the FINAL attempted request's requested tier on an attempt error's
 * routing context. Always written (null included) so a stale value from an
 * earlier attempt can't survive a later attempt that dropped the tier.
 */
function attachRequestedServiceTierToError(error: any, capture: ServiceTierCapture): void {
  if (!error) return;
  error.routingContext = {
    ...(error.routingContext || {}),
    requestedServiceTier: capture.tier,
    requestedServiceTierRaw: capture.raw,
  };
}

type RoutingContextCarrier = { routingContext?: Record<string, unknown> };

/**
 * Ensures an attempt error carries the identity of the target that produced
 * it. Errors synthesized before/after fetch (TTFB stalls, stream probe
 * failures, transport errors) have no provider response context of their own,
 * so persisted error details would otherwise show only the incoming API type.
 * Existing routing context fields (status, provider body, cooldown flags) win.
 */
export function attachProviderRoutingContext(
  error: unknown,
  route: Pick<RouteResult, 'provider' | 'model'>,
  targetApiType: string,
  upstreamModel: string | undefined,
  url?: string
): void {
  if (!error || typeof error !== 'object') return;
  const carrier = error as RoutingContextCarrier;
  carrier.routingContext = {
    provider: route.provider,
    targetModel: route.model,
    ...(upstreamModel ? { upstreamModel } : {}),
    targetApiType,
    ...(url ? { url } : {}),
    ...(carrier.routingContext || {}),
  };
}

export type StandardAttemptResult =
  { outcome: 'success'; response: UnifiedChatResponse } | { outcome: 'retry'; error: any };

/**
 * Derives the stall config to hand the post-fetch streaming probe: the
 * pristine (full, per-request-configured) TTFB budget minus however long
 * fetch() itself already took to return headers. Pure function of the
 * PRISTINE config — never of a previously-derived one — so calling it again
 * for a later retry iteration can't compound an earlier iteration's
 * reduction (see the reset in `executeStandardAttempt`'s retry loop).
 *
 * `null`/`undefined` pass through unchanged (TTFB stall detection disabled
 * for this request). When `pristineConfig.ttfbMs` is itself `null`, the
 * config is returned as-is too — there's no budget to subtract from.
 */
export function deriveProbeStallConfig(
  pristineConfig: StallConfig | null | undefined,
  fetchElapsedMs: number
): StallConfig | null | undefined {
  if (!pristineConfig || pristineConfig.ttfbMs == null) return pristineConfig;

  const remainingTtfbMs = Math.max(0, pristineConfig.ttfbMs - fetchElapsedMs);
  // Fetch returned just barely within (or beyond) the TTFB window — no time
  // left for the probe. Signal "skip the probe" via null and let the
  // pipeline handle it, rather than arming a probe with ~0ms to work with.
  return remainingTtfbMs <= 0
    ? { ...pristineConfig, ttfbMs: null }
    : { ...pristineConfig, ttfbMs: remainingTtfbMs };
}

export interface StandardAttemptContext {
  host: RequestManagerHost;
  providerPayload: any;
  /** Post-adapter model actually being dispatched; derived from providerPayload.model when present. */
  upstreamModel?: string;
  request: UnifiedChatRequest;
  requestWithTargetModel: UnifiedChatRequest;
  route: RouteResult;
  targetApiType: string;
  transformer: any;
  bypassTransformation: boolean;
  adapters: ResolvedAdapter[];
  signal?: AbortSignal;
  stallConfig?: StallConfig | null;
  attemptTimeout: { signal: AbortSignal; isTimedOut: () => boolean; cleanup: () => void };
  failoverEnabled: boolean;
  hasNextTarget: boolean;
  retryableStatusCodes: number[];
  retryableErrors: string[];
  retryHistory: RetryAttemptRecord[];
  attemptedProviders: string[];
  sessionKey: string | null;
  release: () => void;
}

/** Executes a regular HTTP provider attempt and reports whether failover should continue. */
export async function executeStandardAttempt(
  context: StandardAttemptContext
): Promise<StandardAttemptResult> {
  // The requested service tier must reflect the FINAL provider-bound request
  // (after copy-on-write strip retries or an OAuth header rebuild), not the
  // stale pre-loop payload/headers the caller still holds. The attempt loop
  // records it at each fetch boundary; this outer catch guarantees every
  // thrown error carries it out to the caller's failure handler.
  const attemptedTier: { current: ServiceTierCapture } = {
    current: { tier: null, raw: null },
  };
  try {
    return await runStandardAttempt(context, attemptedTier);
  } catch (error: any) {
    attachRequestedServiceTierToError(error, attemptedTier.current);
    throw error;
  }
}

async function runStandardAttempt(
  context: StandardAttemptContext,
  attemptedTier: { current: ServiceTierCapture }
): Promise<StandardAttemptResult> {
  const {
    host,
    request: currentRequest,
    requestWithTargetModel,
    route,
    targetApiType,
    transformer,
    bypassTransformation,
    adapters,
    signal,
    stallConfig: initialStallConfig,
    attemptTimeout,
    failoverEnabled,
    hasNextTarget,
    retryableStatusCodes,
    retryableErrors,
    retryHistory,
    attemptedProviders,
    sessionKey,
    release: doRelease,
  } = context;

  // Retry outcomes travel back to the caller as values (not throws), so they
  // must be tagged here too — the outer catch only covers thrown errors.
  const retry = (error: any): StandardAttemptResult => {
    attachRequestedServiceTierToError(error, attemptedTier.current);
    return { outcome: 'retry', error };
  };

  // Mutable (not const): the unsupported-param strip-and-retry path below
  // rebuilds this via copy-on-write (deleteDottedPath) rather than mutating
  // in place, so a successful strip must reassign this binding.
  let providerPayload = context.providerPayload;
  const upstreamModel =
    typeof context.upstreamModel === 'string' && context.upstreamModel.length > 0
      ? context.upstreamModel
      : typeof providerPayload?.model === 'string' && providerPayload.model.length > 0
        ? providerPayload.model
        : route.model;
  // Pristine snapshot taken once, outside the loop. Every retry iteration
  // below resets `effectiveStallConfig` from THIS rather than carrying
  // forward whatever the previous iteration's post-fetch adjustment left it
  // as — otherwise a same-target strip-and-retry (thinking-signature or
  // unsupported-param, below) would inherit a reduced or null ttfbMs from
  // the failed attempt instead of the full configured budget.
  const pristineStallConfig = initialStallConfig;
  let effectiveStallConfig: typeof pristineStallConfig;

  const incomingApi = currentRequest.incomingApiType || 'unknown';
  let url = host.buildRequestUrl(route, transformer, requestWithTargetModel, targetApiType);
  // Headers are rebuilt from this base at the start of every retry iteration so
  // the auto fast-mode beta tracks the CURRENT payload (a strip-and-retry that
  // removes `speed` must drop the beta too).
  let baseHeaders = host.setupHeaders(route, targetApiType, requestWithTargetModel);
  let headers: typeof baseHeaders;

  logger.info(
    `Dispatching ${currentRequest.model} to ${route.provider}:${route.model} ${incomingApi} <-> ${transformer.name}`
  );

  // Reactive auto-compat: bounded per-target state so a strip-and-retry
  // cycle (see the 400 handling below) can't loop forever (see
  // dispatcher-auto-compat.ts for the matching/bound logic). Independent
  // budgets bound each mechanism even when retries interleave.
  const paramStripState = createUnsupportedParamStripState();
  const strictToolSchemaStripState = createStrictToolSchemaStripState();
  const thinkingStripState = createThinkingSignatureStripState();
  const advisorStripState = createAdvisorResultStripState();
  const liteToolStripState = createLiteToolStripState();
  const encryptedReasoningStripState = createEncryptedReasoningStripState();
  let oauthRefreshAttempted = false;

  // Looped so a strip-and-retry can redo the fetch against the SAME target
  // without returning to the caller's failover loop — failing over would
  // just hit the same "client sent an unsupported param" problem on the
  // next provider too. Logging the payload inside the loop means a
  // strip-retry's silly-level log reflects the field that was actually
  // removed, not just the original request.
  let response: Response;
  let stickyExpiresAt: number;
  while (true) {
    // Reset to the pristine, full TTFB budget at the start of every
    // iteration — see the comment on `pristineStallConfig` above.
    effectiveStallConfig = pristineStallConfig;

    if (getApiBaseType(targetApiType) === 'responses') {
      const proactiveStrip = stripPreviouslyRejectedEncryptedReasoning(
        providerPayload,
        route.config
      );
      if (proactiveStrip.strippedCount > 0) {
        providerPayload = proactiveStrip.payload;
        logger.debug(
          `Auto-compat: ${route.provider}/${route.model} replayed encrypted reasoning previously rejected by this target — stripped ${proactiveStrip.strippedCount} reasoning item(s) before sending`
        );
      }
    }

    // Rebuild from the client/base headers and layer on the beta implied by the
    // current payload, so a strip that removed `speed` also loses the auto beta.
    headers = { ...baseHeaders };
    applyAutoAnthropicBetas(headers, providerPayload, targetApiType);

    // Capture the EXACT payload/headers this iteration will send. Re-captured
    // every iteration so a copy-on-write strip retry or an OAuth header
    // rebuild (which `continue`s back through here) is reflected, and the
    // final failure never falls back to the stale pre-loop request.
    attemptedTier.current = extractRequestedServiceTier(providerPayload, headers, targetApiType);

    logger.silly('Upstream Request Payload', providerPayload);

    let stallAbortController: AbortController | undefined;
    let ttfbTimerId: ReturnType<typeof setTimeout> | undefined;
    const dispatchStartTime = Date.now();
    stickyExpiresAt = dispatchStartTime + resolveStickyCacheTtlMs(providerPayload, targetApiType);

    // When TTFB stall detection is configured for streaming requests, wrap
    // the fetch + probe in a single timeout that covers the entire TTFB
    // window (from request dispatch to receiving ttfbBytes of body data).
    // This handles the case where fetch() itself blocks for a long time
    // waiting for HTTP response headers from a slow provider.
    if (currentRequest.stream && effectiveStallConfig?.ttfbMs != null) {
      // Create a separate AbortController for the TTFB stall timeout.
      // We don't use the route's abortController because an abort there
      // means the client disconnected — we need a distinct signal for
      // "provider is too slow to start responding".
      stallAbortController = new AbortController();
      const combinedSignal = AbortSignal.any([attemptTimeout.signal, stallAbortController.signal]);

      const ttfbMs = effectiveStallConfig.ttfbMs!;
      ttfbTimerId = setTimeout(() => {
        stallAbortController!.abort(
          new DOMException(
            `Stream stalled: TTFB timeout — no response within ${ttfbMs}ms`,
            'TimeoutError'
          )
        );
      }, ttfbMs);
      ttfbTimerId.unref?.();

      try {
        response = await host.executeProviderRequest(url, headers, providerPayload, combinedSignal);
      } catch (fetchError: any) {
        // Client disconnected takes priority over stall detection —
        // if the client is gone, no point retrying.
        if (signal?.aborted) {
          clearTimeout(ttfbTimerId);
          throw host.buildCancelledError(signal);
        }

        // If the error was caused by our TTFB stall timeout, synthesize
        // a stall result instead of treating it as a generic network error.
        if (stallAbortController.signal.aborted) {
          clearTimeout(ttfbTimerId);
          const stallError = new Error(
            `Stream stalled: TTFB timeout — no response within ${ttfbMs}ms`
          );
          attachProviderRoutingContext(stallError, route, targetApiType, upstreamModel, url);

          const canRetryStall =
            failoverEnabled &&
            hasNextTarget &&
            (host.isRetryableNetworkError(stallError, retryableErrors) ||
              stallError.message?.includes('stalled'));

          if (canRetryStall) {
            attemptTimeout.cleanup();
            await host.recordAttemptMetric(route, currentRequest.requestId, false, {
              isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
              isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
              visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
            });
            host.appendFailureAttempt(
              retryHistory,
              route,
              stallError,
              targetApiType,
              true,
              upstreamModel
            );
            CooldownManager.getInstance().markProviderStallFailure(
              route.provider,
              route.model,
              host.formatFailureReason(stallError)
            );
            host.saveIntermediateError(
              currentRequest.requestId,
              targetApiType || 'chat',
              stallError
            );
            logger.info(
              `TTFB stall: fetch timed out after ${ttfbMs}ms for ${route.provider}/${route.model}, retrying with next provider`
            );
            doRelease();
            return retry(stallError);
          }
          doRelease();
          throw stallError;
        }
        throw fetchError;
      }

      // Fetch returned — clear the TTFB timer (we beat the timeout)
      clearTimeout(ttfbTimerId);

      // Adjust the stall config's ttfbMs for the probe — subtract the time
      // already spent waiting for fetch() to return. The probe only needs
      // to cover the remaining time until the byte threshold is met. Always
      // derived from the PRISTINE snapshot (never from the possibly
      // already-reduced `effectiveStallConfig`), so a value computed on a
      // previous retry iteration can never compound into this one.
      const fetchElapsed = Date.now() - dispatchStartTime;
      effectiveStallConfig = deriveProbeStallConfig(pristineStallConfig, fetchElapsed);
    } else {
      response = await host.executeProviderRequest(
        url,
        headers,
        providerPayload,
        attemptTimeout.signal
      );
    }

    if (!response.ok) {
      const errorText = await readProviderErrorBody(response);

      // Reactive OAuth refresh: an upstream 401 from an OAuth provider indicates
      // that the access token was revoked or expired upstream before our local
      // timestamp. Force a fresh token exchange and retry the same target once.
      if (response.status === 401 && !oauthRefreshAttempted && isOAuthRoute(route, targetApiType)) {
        oauthRefreshAttempted = true;
        logger.warn(
          `OAuth: Upstream 401 from ${route.provider}/${route.model} — attempting reactive token refresh and retry`
        );
        try {
          const refreshed = await refreshOAuthRoute(route, targetApiType, attemptTimeout.signal);
          if (refreshed) {
            url = host.buildRequestUrl(route, transformer, requestWithTargetModel, targetApiType);
            baseHeaders = host.setupHeaders(route, targetApiType, requestWithTargetModel);
            logger.info(
              `OAuth: Successfully refreshed credentials for ${route.provider}/${route.model} after 401 — retrying attempt`
            );
            continue;
          }
        } catch (refreshErr: any) {
          if (attemptTimeout.signal.aborted || signal?.aborted) {
            throw refreshErr;
          }
          logger.error(
            `OAuth: Failed to refresh credentials for ${route.provider}/${route.model} after 401: ${refreshErr?.message ?? refreshErr}`
          );
        }
      }

      // Reactive auto-compat: a 400 can name a problem that failing over
      // won't fix — every remaining target would reject the same request
      // the same way — so the mechanisms below strip the offending content
      // and retry the SAME target instead. Checked in order:
      //
      //   0. OpenAI Responses: strip rejected encrypted reasoning and detach
      //      dependent output items, then retry the same target.
      //   1. Stale thinking-block signatures: alias-level failover can
      //      replay a conversation whose `thinking`/`redacted_thinking`
      //      blocks were signed by a DIFFERENT Claude model/session than
      //      the one we're now targeting, and Anthropic 400s naming the
      //      stale signature specifically.
      //   2. Account-bound advisor results: failover can replay a
      //      conversation whose `advisor_tool_result` was sealed (encrypted)
      //      by a DIFFERENT Claude account than the one we're now targeting,
      //      and Anthropic 400s "Advisor tool result content could not be
      //      processed." — same failure class as (1).
      //   3. Unsupported/unknown parameters: some upstreams 400 naming one specific
      //      client-sent field (e.g. LobeHub's gpt-5.5 traffic sending
      //      safety_identifier / prompt_cache_key that a provider rejects).
      //   4. Unsupported responses:lite tools: real Codex CLI traffic
      //      declares a `web_search` tool by default, but the
      //      responses:lite wire contract only allows function/custom/
      //      tool_search tools — the 400 names the restriction generically,
      //      not the specific tool(s), so every disallowed tool is stripped
      //      at once.
      //   5. Forced tool_choice: newer Claude models reject it. Only relaxed
      //      for clients of another format, which cannot know that; a Messages
      //      client chose the Anthropic value itself and gets the error.
      if (response.status === 400) {
        const rejectedReasoningId =
          getApiBaseType(targetApiType) === 'responses'
            ? planEncryptedReasoningStrip(errorText, encryptedReasoningStripState)
            : undefined;
        if (rejectedReasoningId) {
          const stripResult = stripEncryptedReasoningItems(providerPayload, rejectedReasoningId);
          if (stripResult.strippedCount > 0) {
            recordRejectedEncryptedReasoning(route.config, rejectedReasoningId);
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected encrypted reasoning — ` +
                `stripped ${stripResult.strippedCount} reasoning item(s) and retrying the same target ` +
                `(attempt ${encryptedReasoningStripState.attempts}/${MAX_ENCRYPTED_REASONING_STRIP_RETRIES})`
            );
            continue;
          }
          refundEncryptedReasoningStrip(encryptedReasoningStripState, rejectedReasoningId);
        }

        if (planThinkingSignatureStrip(errorText, providerPayload, thinkingStripState)) {
          const stripResult = stripThinkingSignatureBlocks(providerPayload);
          if (stripResult.strippedCount > 0) {
            // Copy-on-write, like the unsupported-param strip below: the
            // strip returns a NEW payload and never mutates the original
            // (whose `messages` can be shared by reference with the
            // long-lived request), so a successful strip reassigns the
            // binding.
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected a stale thinking-block ` +
                `signature — stripped ${stripResult.strippedCount} thinking block(s)` +
                (stripResult.droppedThinkingConfig
                  ? ` and removed the request thinking config (open tool-use cycle no longer starts with a thinking block)`
                  : '') +
                ` and retrying the same target (attempt ${thinkingStripState.attempts}/${MAX_THINKING_SIGNATURE_STRIP_RETRIES})`
            );
            continue;
          }
          // Zero blocks stripped — planThinkingSignatureStrip's structural
          // `messages`-array check also matches OpenAI-format payloads,
          // which never carry thinking blocks. Retrying would resend a
          // byte-identical request, so fall through to the unsupported-param
          // check / normal failover handling below instead of retrying this
          // target — and refund the planned attempt: no retry happened, so
          // the one-per-target budget stays available for a later genuine
          // signature 400. Loop-safe because this branch never `continue`s.
          refundThinkingSignatureStrip(thinkingStripState);
        }

        if (planAdvisorResultStrip(errorText, providerPayload, advisorStripState)) {
          const stripResult = stripAdvisorResultBlocks(providerPayload);
          if (stripResult.strippedCount > 0) {
            // Copy-on-write, like the thinking-signature strip above: a NEW
            // payload is returned and the original (whose `messages` can be
            // shared by reference with the long-lived request) is never
            // mutated, so a successful strip reassigns the binding.
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected an account-bound advisor ` +
                `result — stripped ${stripResult.strippedCount} advisor exchange(s) and retrying the ` +
                `same target (attempt ${advisorStripState.attempts}/${MAX_ADVISOR_RESULT_STRIP_RETRIES})`
            );
            continue;
          }
          // Zero blocks stripped — planAdvisorResultStrip's structural
          // `messages`-array check also matches OpenAI-format payloads, which
          // never carry advisor blocks. Retrying would resend a byte-identical
          // request, so fall through to the unsupported-param check / normal
          // failover handling below instead of retrying this target — and
          // refund the planned attempt so a later genuine advisor 400 still
          // gets its one strip-and-retry. Loop-safe: this branch never
          // `continue`s.
          refundAdvisorResultStrip(advisorStripState);
        }

        const paramToStrip = planUnsupportedParamStrip(errorText, paramStripState);
        if (paramToStrip) {
          const stripResult = deleteDottedPath(providerPayload, paramToStrip);
          if (stripResult.deleted) {
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected unsupported parameter ` +
                `'${paramToStrip}' — stripping it and retrying the same target ` +
                `(attempt ${paramStripState.attempts}/${MAX_UNSUPPORTED_PARAM_STRIP_RETRIES})`
            );
            continue;
          }
          // Nothing was actually removed (a rejected __proto__/constructor/
          // prototype segment, or the named field wasn't present) —
          // resending the SAME payload would just repeat the identical
          // upstream rejection, so fall through to normal failover/error
          // handling below instead of retrying this target again.
        }

        const strictSchemaProperty = planStrictToolSchemaStrip(
          errorText,
          strictToolSchemaStripState
        );
        if (strictSchemaProperty) {
          const stripResult = stripOptionalToolSchemaProperties(providerPayload);
          if (stripResult.strippedCount > 0) {
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected strict-mode tool schema ` +
                `property '${strictSchemaProperty}' — removed ${stripResult.strippedCount} ` +
                `optional tool parameter(s) across all schemas and retrying the same target ` +
                `(attempt ${strictToolSchemaStripState.attempts}/${MAX_STRICT_TOOL_SCHEMA_STRIP_RETRIES})`
            );
            continue;
          }
          refundStrictToolSchemaStrip(strictToolSchemaStripState, strictSchemaProperty);
        }

        // Gated on targetApiType so an unrelated 400 that happens to match
        // the (fairly specific) error pattern can never trigger a strip on a
        // non-lite target — the pattern match alone was already unlikely to
        // misfire, but this removes the class of risk entirely for free.
        if (
          targetApiType.toLowerCase() === 'responses:lite' &&
          planLiteToolStrip(errorText, liteToolStripState)
        ) {
          const stripResult = stripLiteUnsupportedTools(providerPayload);
          if (stripResult.strippedCount > 0) {
            providerPayload = stripResult.payload;
            logger.warn(
              `Auto-compat: ${route.provider}/${route.model} rejected tool(s) unsupported by ` +
                `responses:lite — stripped ${stripResult.strippedCount} tool(s) and retrying the ` +
                `same target (attempt ${liteToolStripState.attempts}/${MAX_LITE_TOOL_STRIP_RETRIES})`
            );
            continue;
          }
          // Nothing was actually removed (no `tools` array, or every
          // declared tool was already an allowed type) — resending the SAME
          // payload would just repeat the identical upstream rejection, so
          // fall through to normal failover/error handling below.
        }

        const relaxedPayload =
          getApiBaseType(incomingApi) === 'messages'
            ? undefined
            : relaxForcedToolChoice(errorText, providerPayload);
        if (relaxedPayload) {
          providerPayload = relaxedPayload;
          logger.warn(
            `Auto-compat: ${route.provider}/${route.model} rejected a forced tool_choice — ` +
              `using 'auto' and retrying the same target`
          );
          continue;
        }
      }

      const canRetry =
        failoverEnabled &&
        hasNextTarget &&
        host.isRetryableStatus(response.status, retryableStatusCodes);

      try {
        await host.handleProviderError(
          response,
          route,
          errorText,
          url,
          headers,
          targetApiType,
          currentRequest.requestId
        );
      } catch (e: any) {
        if (signal?.aborted) throw host.buildCancelledError(signal);
        host.appendFailureAttempt(retryHistory, route, e, targetApiType, canRetry, upstreamModel);

        if (canRetry) {
          attemptTimeout.cleanup();
          doRelease();
          await host.recordAttemptMetric(route, currentRequest.requestId, false, {
            isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
            isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
            visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
          });
          // Only mark as failed if the error actually triggered a cooldown (i.e., it's not a caller error like validation)
          // Caller errors (400 validation errors, 413, 422) should not cause cooldown
          if (e?.routingContext?.cooldownTriggered) {
            CooldownManager.getInstance().markProviderFailure(
              route.provider,
              route.model,
              undefined,
              host.formatFailureReason(e, true)
            );
          }
          host.saveIntermediateError(currentRequest.requestId, targetApiType || 'chat', e);
          logger.warn(
            `Failover: retrying after HTTP ${response.status} from ${route.provider}/${route.model}`
          );
          return retry(e);
        }

        doRelease();
        throw e;
      }
    }

    break;
  }

  // 5. Handle Response
  if (currentRequest.stream) {
    // effectiveStallConfig was already computed before the fetch above.
    // If TTFB stall is still active (fetch returned within TTFB but body
    // hasn't met the byte threshold yet), the probe will continue checking.
    const streamProbe = await host.probeStreamingStart(response, effectiveStallConfig);

    if (!streamProbe.ok) {
      const error = streamProbe.error;
      attachProviderRoutingContext(error, route, targetApiType, upstreamModel, url);

      const canRetry =
        failoverEnabled &&
        hasNextTarget &&
        !streamProbe.streamStarted &&
        (host.isRetryableNetworkError(error, retryableErrors) ||
          error.message?.includes('stalled') ||
          (error as any).isStreamError === true ||
          (error as any).routingContext?.statusCode !== undefined);

      if (canRetry) {
        attemptTimeout.cleanup();
        await host.recordAttemptMetric(route, currentRequest.requestId, false, {
          isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
          isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
          visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
        });
        host.appendFailureAttempt(retryHistory, route, error, targetApiType, true, upstreamModel);
        if (error.message?.includes('stalled')) {
          CooldownManager.getInstance().markProviderStallFailure(
            route.provider,
            route.model,
            host.formatFailureReason(error)
          );
        } else {
          CooldownManager.getInstance().markProviderFailure(
            route.provider,
            route.model,
            (error as any).cooldownDuration,
            host.formatFailureReason(error)
          );
        }
        host.saveIntermediateError(currentRequest.requestId, targetApiType || 'chat', error);
        logger.warn(
          `Failover: retrying stream before first byte after ${route.provider}/${route.model} failure: ${error.message}`
        );
        doRelease();
        return retry(error);
      }

      if ((error as any).isStreamError || (error as any).routingContext?.cooldownTriggered) {
        CooldownManager.getInstance().markProviderFailure(
          route.provider,
          route.model,
          (error as any).cooldownDuration,
          host.formatFailureReason(error)
        );
      }

      doRelease();
      throw error;
    }

    const streamResponse = host.handleStreamingResponse(
      streamProbe.response,
      currentRequest,
      route,
      targetApiType,
      bypassTransformation,
      adapters
    );

    // Wrap the stream to release the concurrency slot when the stream
    // is fully consumed, cancelled, or errors out. Without this, the
    // slot would never be released for streaming responses.
    if (streamResponse.stream) {
      const originalStream = streamResponse.stream;
      const reader = originalStream.getReader();
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          reader.releaseLock();
          doRelease();
        }
      };
      streamResponse.stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              release();
            } else {
              controller.enqueue(value);
            }
          } catch (e) {
            controller.error(e);
            release();
          }
        },
        cancel(reason) {
          release();
          return originalStream.cancel(reason);
        },
      });
    }

    await host.recordAttemptMetric(route, currentRequest.requestId, true, {
      isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
      isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
      visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
    });
    CooldownManager.getInstance().markProviderSuccess(route.provider, route.model);
    host.recordStickySession(sessionKey, route, currentRequest, stickyExpiresAt);
    host.appendSuccessAttempt(retryHistory, route, targetApiType, upstreamModel);
    host.attachAttemptMetadata(
      streamResponse,
      attemptedProviders,
      retryHistory,
      route,
      targetApiType,
      upstreamModel
    );
    attachRequestedServiceTier(streamResponse, providerPayload, headers, targetApiType);
    attemptTimeout.cleanup();
    return { outcome: 'success', response: streamResponse };
  }

  const nonStreamingResponse = await host.handleNonStreamingResponse(
    response,
    currentRequest,
    route,
    targetApiType,
    transformer,
    bypassTransformation,
    adapters
  );

  // T5: empty-completion failover (see empty-completion.ts). An upstream 200
  // whose transformed completion has zero visible output (no text, tool
  // calls, reasoning, images, or citations) reads as a hard error to clients
  // like LobeHub (`ModelEmptyCompletion`) / KiloCode. Treat it as a
  // retryable target failure so normal failover proceeds to the next
  // candidate — UNLESS this is the last target, in which case the empty
  // response is returned as-is: an empty 200 from every candidate is still a
  // valid upstream answer, so failover-exhaustion semantics must stay
  // unchanged (no conversion into a 5xx).
  //
  // `clientError` is excluded on purpose: some transformers (e.g. Gemini's
  // MALFORMED_FUNCTION_CALL — transformGeminiResponse) deliberately populate
  // a clientError-carrying response with no visible output — a distinct,
  // pre-existing "signal the client directly, no failover, no cooldown"
  // mechanism handled later in response-handler.ts (see its
  // `!unifiedResponse.stream && unifiedResponse.clientError` branch). Letting
  // empty-completion failover fire here would silently discard that specific
  // diagnostic and introduce retries where they were deliberately excluded,
  // so any clientError takes precedence and is never treated as empty.
  const canRetryEmptyCompletion =
    failoverEnabled &&
    hasNextTarget &&
    !nonStreamingResponse.clientError &&
    isEmptyUnifiedResponse(nonStreamingResponse);
  if (canRetryEmptyCompletion) {
    attemptTimeout.cleanup();
    doRelease();
    await host.recordAttemptMetric(route, currentRequest.requestId, false, {
      isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
      isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
      visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
    });
    const emptyCompletionError = new Error(EMPTY_COMPLETION_REASON) as any;
    emptyCompletionError.routingContext = {
      provider: route.provider,
      targetModel: route.model,
      targetApiType,
      statusCode: 200,
      // Not a provider-health issue — the HTTP call itself succeeded, it
      // just carried no visible output — so cooldown must be skipped here,
      // mirroring how caller-errors (400 non-quota, 413, 422) skip
      // CooldownManager.markProviderFailure above.
      cooldownTriggered: false,
    };
    host.appendFailureAttempt(
      retryHistory,
      route,
      emptyCompletionError,
      targetApiType,
      true,
      upstreamModel
    );
    host.saveIntermediateError(
      currentRequest.requestId,
      targetApiType || 'chat',
      emptyCompletionError
    );
    logger.warn(
      `Failover: retrying after empty completion (no visible output) from ${route.provider}/${route.model}`
    );
    return retry(emptyCompletionError);
  }

  await host.recordAttemptMetric(route, currentRequest.requestId, true, {
    isVisionFallthrough: (currentRequest as any)._hasVisionFallthrough,
    isDescriptorRequest: (currentRequest as any)._isVisionDescriptorRequest,
    visionFallthroughModel: (currentRequest as any)._visionFallthroughModel,
  });

  if ((currentRequest as any)._isVisionDescriptorRequest && host.getUsageStorage()) {
    // ... (this part is fine)
  }

  CooldownManager.getInstance().markProviderSuccess(route.provider, route.model);
  host.recordStickySession(sessionKey, route, currentRequest, stickyExpiresAt);
  host.appendSuccessAttempt(retryHistory, route, targetApiType, upstreamModel);
  host.attachAttemptMetadata(
    nonStreamingResponse,
    attemptedProviders,
    retryHistory,
    route,
    targetApiType,
    upstreamModel
  );
  attachRequestedServiceTier(nonStreamingResponse, providerPayload, headers, targetApiType);
  doRelease();
  attemptTimeout.cleanup();
  return { outcome: 'success', response: nonStreamingResponse };
}
