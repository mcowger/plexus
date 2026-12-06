import crypto from 'node:crypto';
import { Readable } from 'stream';

import { FastifyReply, FastifyRequest } from 'fastify';

import {
  buildSyntheticSafeguardResults,
  collectUnifiedToolIds,
  getRequestedSafeguardTypes,
  resolveSyntheticSafeguardToggle,
  shouldSynthesizeSafeguards,
  wrapUnifiedStreamWithSyntheticSafeguards,
} from '../../transformers/anthropic/synthetic-safeguards';
import { Transformer } from '../../types/transformer';
import { UnifiedChatResponse } from '../../types/unified';
import { UsageRecord } from '../../types/usage';
import { getApiBaseType } from '../../utils/api-format';
import { calculateCosts, type CostAttribution } from '../../utils/calculate-costs';
import { rewriteGeminiMalformedFunctionCallStream } from '../../utils/gemini-malformed-function-call';
import { logger } from '../../utils/logger';
import { applyProviderReportedCost, applyUsageCostDetails } from '../../utils/provider-cost';
import { sanitizeHeaders } from '../../utils/sanitize-headers';
import { extractUsageCostDetails } from '../../utils/usage-normalizer';
import {
  createStreamVisibilityTracker,
  isStreamEmpty,
  observeStreamChunk,
} from '../dispatch/empty-completion';
import { TransformerFactory } from '../dispatch/transformer-factory';
import { DebugLoggingInspector, UsageInspector } from '../inspectors/index';
import { type StallConfig, StallInspector } from '../inspectors/stall-inspector';
import { DebugManager } from '../observability/debug-manager';
import { UsageStorageService } from '../observability/usage-storage';
import { QuotaEnforcer } from '../quota/quota-enforcer';
import { buildQuotaHeaders, recordQuotaUsage } from '../quota/quota-middleware';
import { CooldownManager } from '../runtime/cooldown-manager';
import { interceptResponseEvents } from './response-event-callback';

function getHeaderValue(request: FastifyRequest, headerName: string): string | undefined {
  const value = request.headers?.[headerName];
  return Array.isArray(value) ? value[0] : value;
}

function hasValidAdminKey(request: FastifyRequest): boolean {
  const adminKey = process.env.ADMIN_KEY;
  const providedKey = getHeaderValue(request, 'x-admin-key');
  if (!adminKey || !providedKey) return false;
  const adminKeyHash = crypto.createHash('sha256').update(adminKey).digest();
  const providedKeyHash = crypto.createHash('sha256').update(providedKey).digest();
  return crypto.timingSafeEqual(adminKeyHash, providedKeyHash);
}

function shouldIncludePlaygroundRouting(request: FastifyRequest): boolean {
  return getHeaderValue(request, 'x-plexus-playground') === 'true' && hasValidAdminKey(request);
}

function formatClientError(
  apiType: 'chat' | 'messages' | 'gemini' | 'responses' | 'completions',
  error: NonNullable<UnifiedChatResponse['clientError']>
): Record<string, unknown> {
  if (apiType === 'gemini') {
    return {
      error: {
        code: error.statusCode,
        status: 'UNAVAILABLE',
        message: error.message,
      },
    };
  }

  if (apiType === 'messages') {
    return {
      type: 'error',
      error: { type: 'api_error', message: error.message },
    };
  }

  return {
    error: {
      message: error.message,
      type: 'server_error',
      code: 'upstream_malformed_function_call',
    },
  };
}

function prepareUnaryResponsePayload(
  usageRecord: Partial<UsageRecord>,
  responseBody: unknown
): { payload: unknown; isJsonString: boolean } {
  if (responseBody == null) return { payload: responseBody, isJsonString: false };
  if (Buffer.isBuffer(responseBody)) {
    if (responseBody.length > 0) usageRecord.responseBytes = responseBody.length;
    return { payload: responseBody, isJsonString: false };
  }
  if (typeof responseBody === 'string') {
    const byteLength = Buffer.byteLength(responseBody, 'utf8');
    if (byteLength > 0) usageRecord.responseBytes = byteLength;
    return { payload: responseBody, isJsonString: false };
  }
  try {
    const serialized = JSON.stringify(responseBody);
    if (typeof serialized === 'string') {
      const byteLength = Buffer.byteLength(serialized, 'utf8');
      if (byteLength > 0) usageRecord.responseBytes = byteLength;
      return { payload: serialized, isJsonString: true };
    }
  } catch {
    // Fall back to letting Fastify handle non-standard serialization.
  }
  return { payload: responseBody, isJsonString: false };
}

/**
 * Rewrites the `model` field(s) in raw bypass (pass-through) SSE bytes so the
 * client sees the requested alias instead of the upstream provider slug.
 * Line-buffered to handle chunk-split frames; each `data:` JSON payload is
 * parsed and `model`/`modelVersion` overwritten when present.
 */
function rewriteBypassStreamModel(
  clientModelName: string
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = '';

  const rewriteLine = (rawLine: string): string => {
    // SSE frames may be terminated with \r\n; strip a trailing \r before
    // matching so the regex sees the bare line, and restore it on output.
    const hasCR = rawLine.endsWith('\r');
    const line = hasCR ? rawLine.slice(0, -1) : rawLine;
    const match = /^(data:\s*)(.*)$/.exec(line);
    const cr = hasCR ? '\r' : '';
    if (!match || match[2] === '[DONE]') return rawLine;
    try {
      const payload = JSON.parse(match[2]!) as Record<string, unknown>;
      let changed = false;
      if (payload.model !== undefined && payload.model !== clientModelName) {
        payload.model = clientModelName;
        changed = true;
      }
      if (payload.modelVersion !== undefined && payload.modelVersion !== clientModelName) {
        payload.modelVersion = clientModelName;
        changed = true;
      }
      const message = payload.message as Record<string, unknown> | undefined;
      if (message && message.model !== undefined && message.model !== clientModelName) {
        message.model = clientModelName;
        changed = true;
      }
      const response = payload.response as Record<string, unknown> | undefined;
      if (response && response.model !== undefined && response.model !== clientModelName) {
        response.model = clientModelName;
        changed = true;
      }
      return changed ? `${match[1]}${JSON.stringify(payload)}${cr}` : rawLine;
    } catch {
      return rawLine;
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${rewriteLine(line)}\n`));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(rewriteLine(buffer)));
    },
  });
}
/**
 * handleResponse
 *
 * Core utility for finalizing LLM responses.
 * 1. Updates usage records with provider and model info.
 * 2. Handles either Streaming (via TransformStream) or Unary (JSON) responses.
 * 3. Calculates costs and saves records to the database.
 * 4. Attaches inspectors for logging and usage analysis.
 */
export async function handleResponse(
  request: FastifyRequest,
  reply: FastifyReply,
  unifiedResponse: UnifiedChatResponse,
  clientTransformer: Transformer,
  usageRecord: Partial<UsageRecord>,
  usageStorage: UsageStorageService,
  startTime: number,
  apiType: 'chat' | 'messages' | 'gemini' | 'responses' | 'completions',
  shouldEstimateTokens: boolean = false,
  originalRequest?: any,
  quotaEnforcer?: QuotaEnforcer,
  keyName?: string,
  abortController?: AbortController,
  stallDetectionResult?: {
    stallInspector: StallInspector;
    addStallConfig: (providerOverrides: {
      stallTtfbMs?: number | null;
      stallTtfbBytes?: number | null;
      stallMinBps?: number | null;
      stallWindowMs?: number | null;
      stallGracePeriodMs?: number | null;
    }) => void;
  } | null,
  onResponse?: (response: unknown, event?: string) => Promise<void>
) {
  // Populate usage record with metadata from the dispatcher's selection
  usageRecord.selectedModelName = unifiedResponse.plexus?.model || unifiedResponse.model; // Fallback to unifiedResponse.model if plexus.model is missing
  usageRecord.provider = unifiedResponse.plexus?.provider || 'unknown';
  usageRecord.canonicalModelName = unifiedResponse.plexus?.canonicalModel || null;

  // Set provider info for debug logging filter
  if (usageRecord.provider) {
    DebugManager.getInstance().setProviderForRequest(usageRecord.requestId!, usageRecord.provider);
  }
  DebugManager.getInstance().setModelAliasForRequest(
    usageRecord.requestId!,
    usageRecord.canonicalModelName || usageRecord.incomingModelAlias || null,
    originalRequest,
    sanitizeHeaders((request.headers ?? {}) as any)
  );
  usageRecord.attemptCount = unifiedResponse.plexus?.attemptCount || 1;
  usageRecord.retryHistory = unifiedResponse.plexus?.retryHistory || null;
  usageRecord.finalAttemptProvider =
    unifiedResponse.plexus?.finalAttemptProvider || usageRecord.provider || null;
  usageRecord.finalAttemptModel =
    unifiedResponse.plexus?.finalAttemptModel || usageRecord.selectedModelName || null;
  usageRecord.allAttemptedProviders =
    unifiedResponse.plexus?.allAttemptedProviders ||
    JSON.stringify([
      `${usageRecord.provider || 'unknown'}/${usageRecord.selectedModelName || unifiedResponse.model}`,
    ]);
  usageRecord.upstreamModel =
    unifiedResponse.plexus?.upstreamModel || usageRecord.finalAttemptModel || null;

  // Echo the model name the client requested back in the response (both
  // transform and bypass paths), so clients that replay the response model
  // (e.g. Claude Code --resume) can re-send it and Plexus can route it.
  const clientModelName = unifiedResponse.plexus?.requestedModel;

  // Service-tier metadata projected from the dispatcher: requested tier from the
  // FINAL outgoing request, actual tier the provider reported (header-based here;
  // the usage inspector refines the streaming/unary body case from the raw snapshot).
  const plexusTiers = unifiedResponse.plexus;
  usageRecord.requestedServiceTier = plexusTiers?.requestedServiceTier ?? null;
  usageRecord.requestedServiceTierRaw = plexusTiers?.requestedServiceTierRaw ?? null;
  usageRecord.serviceTier = plexusTiers?.serviceTier ?? null;
  usageRecord.serviceTierRaw = plexusTiers?.serviceTierRaw ?? null;

  const outgoingApiType = unifiedResponse.plexus?.apiType?.toLowerCase();
  usageRecord.outgoingApiType = outgoingApiType?.toLocaleLowerCase();
  usageRecord.isStreamed = !!unifiedResponse.stream;
  usageRecord.isPassthrough = unifiedResponse.bypassTransformation;

  // Always return Plexus request ID so callers can trace the full story
  reply.header('x-request-id', usageRecord.requestId!);

  // Quota headers (x-plexus-quota*) — works for both unary and streaming
  // since headers are set before the reply is piped either way. Computed
  // from the context checkQuotaMiddleware stashed on the raw request, and
  // the FINAL attempt's resolved provider/model — already known at this
  // point (set immediately above from unifiedResponse.plexus, which reflects
  // the winning candidate after any failover).
  const quotaContext = (request as any).quotaContext ?? null;
  if (quotaContext) {
    const quotaHeaders = buildQuotaHeaders(
      quotaContext,
      usageRecord.finalAttemptProvider || '',
      usageRecord.finalAttemptModel || ''
    );
    for (const [headerName, headerValue] of Object.entries(quotaHeaders)) {
      reply.header(headerName, headerValue);
    }
  }

  const pricing = unifiedResponse.plexus?.pricing;
  const providerDiscount = unifiedResponse.plexus?.providerDiscount;
  const costAttribution: CostAttribution = {
    upstreamModel: unifiedResponse.plexus?.upstreamModel,
    pricingModel: (unifiedResponse.plexus as any)?.pricingModel,
    pricingFallback: (unifiedResponse.plexus as any)?.pricingFallback,
  };
  // Normalize the provider API type to our supported internal constants: 'chat', 'messages', 'gemini'
  const providerApiType = getApiBaseType(unifiedResponse.plexus?.apiType || 'chat');

  // Enable ephemeral debug capture if token estimation is needed
  const debugManager = DebugManager.getInstance();
  const wasDebugEnabled = debugManager.isEnabled();

  if (shouldEstimateTokens) {
    debugManager.markEphemeral(usageRecord.requestId!);
    // Temporarily enable debug mode for this request if not already enabled
    if (!wasDebugEnabled) {
      debugManager.setEnabled(true);
    }
  }

  if (!unifiedResponse.stream && unifiedResponse.clientError) {
    const clientError = unifiedResponse.clientError;
    const responseBody = formatClientError(apiType, clientError);
    const { payload, isJsonString } = prepareUnaryResponsePayload(usageRecord, responseBody);
    DebugManager.getInstance().addTransformedResponse(usageRecord.requestId!, responseBody);
    DebugManager.getInstance().flush(usageRecord.requestId!);
    await finalizeUsage(
      usageRecord,
      unifiedResponse,
      usageStorage,
      startTime,
      pricing,
      providerDiscount,
      quotaEnforcer,
      keyName,
      { responseStatus: 'error', updatePerformanceMetrics: false },
      costAttribution
    );
    usageStorage.saveError(
      usageRecord.requestId!,
      new Error(clientError.message),
      {
        apiType,
        provider: usageRecord.provider,
        targetModel: usageRecord.selectedModelName,
        statusCode: clientError.statusCode,
        code: clientError.code,
        clientSignaled: true,
      },
      keyName
    );
    if (shouldEstimateTokens && !wasDebugEnabled) debugManager.setEnabled(false);
    const errorReply = reply.code(clientError.statusCode);
    if (isJsonString) {
      errorReply.header('Content-Type', 'application/json; charset=utf-8');
    }
    return errorReply.send(payload);
  }

  // --- Scenario A: Streaming Response ---
  if (unifiedResponse.stream) {
    let finalClientStream: ReadableStream;
    let rawStream = unifiedResponse.stream;
    let hasSignaledGeminiMalformedFunctionCall = false;

    // TAP THE RAW STREAM for debugging/usage extraction
    // We always capture the stream BEFORE any transformation to enable usage extraction,
    // even with pass-through optimization. Debug mode only controls DB persistence.
    // The DebugLoggingInspector INSTANCE is kept (not just its tap stream):
    // the cancellation teardown below must finalize() the capture explicitly,
    // because a cancelled pipeline never runs the tap's flush.
    const rawDebugLogging = new DebugLoggingInspector(usageRecord.requestId!, 'raw');
    const rawLogInspector = rawDebugLogging.createInspector(providerApiType);

    const tapStream = new TransformStream({
      transform(chunk, controller) {
        rawLogInspector.write(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        rawLogInspector.end();
      },
    });

    rawStream = rawStream.pipeThrough(tapStream);

    if (providerApiType === 'gemini') {
      rawStream = rawStream.pipeThrough(
        rewriteGeminiMalformedFunctionCallStream((defect) => {
          if (hasSignaledGeminiMalformedFunctionCall) return;
          hasSignaledGeminiMalformedFunctionCall = true;
          usageRecord.responseStatus = 'error';
          usageRecord.finishReason = defect.code;
          usageStorage.saveError(
            usageRecord.requestId!,
            new Error(defect.message),
            {
              apiType,
              provider: usageRecord.provider,
              targetModel: usageRecord.selectedModelName,
              statusCode: defect.statusCode,
              code: defect.code,
              clientSignaled: true,
            },
            keyName
          );
          logger.warn(
            `[gemini] ${defect.code} detected in stream (textLeakDetected=${defect.textLeakDetected}); signaling client without failover or cooldown`
          );
        })
      );
    }

    if (unifiedResponse.bypassTransformation) {
      // Direct pass-through, except for retryable reclassification of Gemini's
      // MALFORMED_FUNCTION_CALL terminal frame. T5 empty-completion detection
      // (below) does not run on this path: bypass mode never produces unified
      // chunk objects to inspect (the client receives raw provider bytes
      // verbatim), and re-parsing every provider's raw SSE format just to
      // detect emptiness is out of scope here.
      // Pass-through: overwrite the model field(s) in raw SSE bytes so the
      // client sees the requested alias, not the upstream slug.
      finalClientStream = clientModelName
        ? rawStream.pipeThrough(rewriteBypassStreamModel(clientModelName))
        : rawStream;
    } else {
      /**
       * Transformation Pipeline:
       * 1. providerTransformer.transformStream: Provider SSE (e.g. OpenAI) -> Unified internal chunks
       * 2. clientTransformer.formatStream: Unified internal chunks -> Client SSE format (e.g. Anthropic)
       */
      // Get the transformer for the outgoing provider's format
      const providerTransformer = TransformerFactory.getTransformer(providerApiType);

      // Step 1: Raw Provider SSE -> Unified internal objects
      const unifiedStream = providerTransformer.transformStream
        ? providerTransformer.transformStream(rawStream)
        : rawStream;

      // T5: empty-completion observability. Streaming can't fail over —
      // headers are already sent by the time we'd know the completion was
      // empty — so this is log/metadata only: tap the UNIFIED chunk stream
      // (the actual UnifiedChatStreamChunk objects `formatStream` is about to
      // consume, not client-encoded bytes) and count content/tool-call/
      // reasoning presence as chunks pass through. Only counts are kept
      // (see empty-completion.ts) — the delta text itself is never buffered,
      // so this can't be (and isn't meant to be) used to retry/replay the
      // response; buffering the full stream purely to support a retry is
      // explicitly out of scope for T5.
      //
      // Only attached when transformStream() actually produced unified chunk
      // objects (the same condition step 1 above already branches on) —
      // otherwise `unifiedStream === rawStream` (raw bytes) and there is
      // nothing chunk-shaped to inspect.
      const visibilityTracker = createStreamVisibilityTracker();
      // "Ended incomplete" outcome seen on the unified error channel
      // (response.incomplete → finish_reason 'length'/'content_filter'), if
      // one passed through. Tracked separately so flush() can tell an
      // upstream-aborted empty turn apart from an ordinary empty completion.
      let terminalIncomplete: { reason: string; message: string } | null = null;
      const saveTerminalError = (code: string, message: string, details: object) => {
        usageStorage.saveError(
          usageRecord.requestId!,
          new Error(message),
          {
            apiType,
            provider: usageRecord.provider,
            targetModel: usageRecord.selectedModelName,
            statusCode: 500,
            code,
            // The terminal frame is relayed to the client as-is (we never
            // suppress the upstream's response.failed/response.incomplete
            // event), so the client does see an explicit terminal signal.
            clientSignaled: true,
            ...details,
          },
          keyName
        );
      };
      const observedUnifiedStream = providerTransformer.transformStream
        ? unifiedStream.pipeThrough(
            new TransformStream({
              transform(chunk, controller) {
                observeStreamChunk(visibilityTracker, chunk);
                // A unified error chunk WITHOUT a finish_reason
                // (response.failed / a mid-stream provider error — however
                // transformStream renders it) means the completion did not
                // finish cleanly. Mark the usage record accordingly (once)
                // so it's never reported as a plain success, nor — via the
                // flush's empty-downgrade below, which only ever touches a
                // plain 'success' — silently reclassified as merely
                // "empty" once the stream ends, and record an inference error
                // so the failure surfaces in the errors log (headers are
                // already sent, so the client-visible stream is unaffected).
                if (chunk?.event === 'error') {
                  if (!chunk.finish_reason) {
                    if (usageRecord.responseStatus !== 'error') {
                      usageRecord.responseStatus = 'error';
                      saveTerminalError(
                        chunk.error?.code ?? 'response_failed',
                        chunk.error?.message ?? 'The model response failed to complete.',
                        {}
                      );
                    }
                  } else if (!terminalIncomplete) {
                    // Error chunks that DO carry a finish_reason are "ended
                    // incomplete" outcomes (response.incomplete →
                    // 'length'/'content_filter'): they ride the unified error
                    // channel for routing but are rendered as a normal finish
                    // for chat clients (and as response.incomplete for
                    // Responses clients) — a successful-if-truncated turn,
                    // not an error — UNLESS the stream produced no visible
                    // output at all, in which case flush() classifies it as
                    // an inference error (the upstream effectively never
                    // answered; recording it as success/"empty" hides a
                    // provider-side abort).
                    terminalIncomplete = {
                      reason: chunk.incomplete_details?.reason ?? chunk.error?.code ?? 'unknown',
                      message:
                        chunk.error?.message ?? `Response ended incomplete: ${chunk.finish_reason}`,
                    };
                  }
                }
                controller.enqueue(chunk);
              },
              flush() {
                // Only ever touch a plain 'success' — never clobber a more
                // specific status (e.g. 'error', set above when a hard-
                // failure chunk passed through, or from the Gemini
                // MALFORMED_FUNCTION_CALL tap above) that may have already
                // been set while this stream was flowing.
                if (isStreamEmpty(visibilityTracker) && usageRecord.responseStatus === 'success') {
                  if (terminalIncomplete) {
                    // Upstream ended the response incomplete before producing
                    // ANY visible output — i.e. it "just stopped responding".
                    // That is a provider-side failure, not an empty turn:
                    // classify it as an error and save an inference error so
                    // it surfaces instead of being silently swallowed.
                    usageRecord.responseStatus = 'error';
                    logger.warn(
                      `Incomplete stream with no visible output (reason=${terminalIncomplete.reason}) ` +
                        `for ${usageRecord.provider ?? 'unknown'}/${usageRecord.selectedModelName ?? 'unknown'} ` +
                        `(alias=${usageRecord.canonicalModelName ?? usageRecord.incomingModelAlias ?? 'n/a'}, ` +
                        `requestId=${usageRecord.requestId}) — recorded as inference error`
                    );
                    saveTerminalError(terminalIncomplete.reason, terminalIncomplete.message, {
                      incompleteDetails: { reason: terminalIncomplete.reason },
                    });
                  } else {
                    usageRecord.responseStatus = 'empty';
                    logger.warn(
                      `Empty completion (no visible output) streamed to client for ` +
                        `${usageRecord.provider ?? 'unknown'}/${usageRecord.selectedModelName ?? 'unknown'} ` +
                        `(alias=${usageRecord.canonicalModelName ?? usageRecord.incomingModelAlias ?? 'n/a'}, ` +
                        `requestId=${usageRecord.requestId})`
                    );
                  }
                }
              },
            })
          )
        : unifiedStream;

      // Synthetic safeguard approval: for Messages clients on opted-in aliases
      // routed to non-Messages targets, track unified tool calls and attach the
      // synthetic verdict to the terminal chunk before Anthropic formatting.
      let safeguardStream = observedUnifiedStream;
      if (apiType === 'messages' && !unifiedResponse.bypassTransformation) {
        const requestedSafeguardTypes = getRequestedSafeguardTypes(originalRequest);
        if (
          shouldSynthesizeSafeguards({
            incomingApiType: apiType,
            originalBody: originalRequest,
            aliasToggle: resolveSyntheticSafeguardToggle(unifiedResponse.plexus?.canonicalModel),
            outgoingApiType: unifiedResponse.plexus?.apiType,
            bypassTransformation: unifiedResponse.bypassTransformation,
            hasClientError: !!unifiedResponse.clientError,
            hasExistingResults: false,
          })
        ) {
          safeguardStream = wrapUnifiedStreamWithSyntheticSafeguards(
            observedUnifiedStream,
            requestedSafeguardTypes
          );
        }
      }

      // Step 2: Unified internal objects -> Client SSE format.
      // Override chunk.model with the requested alias so every client
      // formatStream emits the name the client sent (not the upstream slug).
      const clientStream = clientModelName
        ? safeguardStream.pipeThrough(
            new TransformStream<unknown, unknown>({
              transform(chunk, controller) {
                if (chunk && typeof chunk === 'object') {
                  const record = chunk as Record<string, unknown>;
                  record.model = clientModelName;
                }
                controller.enqueue(chunk);
              },
            })
          )
        : safeguardStream;
      finalClientStream = clientTransformer.formatStream
        ? clientTransformer.formatStream(clientStream)
        : clientStream;
    }

    if (apiType === 'responses' && onResponse) {
      finalClientStream = finalClientStream.pipeThrough(interceptResponseEvents(onResponse));
    }

    // TAP THE TRANSFORMED STREAM for debugging
    // This captures what is actually sent to the client. The terminal
    // callback fires lazily (when the client stream emits its terminal
    // frame), by which point usageInspector below is assigned.
    let usageInspector: UsageInspector;
    const transformedDebugLogging = new DebugLoggingInspector(
      usageRecord.requestId!,
      'transformed',
      () => usageInspector.finalize()
    );
    const transformedLogInspector = transformedDebugLogging.createInspector(apiType);

    const transformedTapStream = new TransformStream({
      transform(chunk, controller) {
        transformedLogInspector.write(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        transformedLogInspector.end();
      },
    });

    finalClientStream = finalClientStream.pipeThrough(transformedTapStream);

    usageInspector = new UsageInspector(
      usageRecord.requestId!,
      usageStorage,
      usageRecord,
      pricing,
      providerDiscount,
      startTime,
      shouldEstimateTokens,
      providerApiType,
      apiType,
      originalRequest,
      quotaEnforcer,
      keyName,
      rawDebugLogging,
      transformedDebugLogging,
      costAttribution
    );

    // Standard SSE headers to prevent buffering and timeouts
    reply.header('Content-Type', 'text/event-stream');
    reply.header('Cache-Control', 'no-cache');
    reply.header('Connection', 'keep-alive');

    /**
     * Build the linear stream pipeline.
     */

    // Convert Web Stream to Node Stream for piping
    const nodeStream = Readable.fromWeb(finalClientStream as any);

    // Insert StallInspector into the pipeline if stall detection is active
    const stallInspector = stallDetectionResult?.stallInspector ?? null;
    if (stallInspector) {
      stallInspector.setRequestId(usageRecord.requestId!);
      stallInspector.setProgressApiType(apiType);
      usageInspector.setStallInspector(stallInspector);
      usageStorage.registerInFlight(
        usageRecord.requestId!,
        stallInspector,
        (usageRecord.apiKey as string | null) ?? null,
        !!unifiedResponse.stream,
        {
          provider: usageRecord.provider ?? null,
          model: usageRecord.selectedModelName ?? null,
          incomingApiType: usageRecord.incomingApiType ?? apiType,
          outgoingApiType: usageRecord.outgoingApiType ?? null,
          isPassthrough: !!usageRecord.isPassthrough,
        }
      );
    }

    // Pipeline: Source -> StallInspector (if active) -> Usage -> Client
    const pipeline = stallInspector
      ? nodeStream.pipe(stallInspector).pipe(usageInspector)
      : nodeStream.pipe(usageInspector);

    // Node's pipe does not forward source errors to downstream streams. Capture
    // consumed usage before destroying the inspector, which otherwise treats a
    // source failure as a client cancellation.
    nodeStream.on('error', (error) => {
      if (
        usageRecord.responseStatus !== 'cancelled' &&
        usageRecord.responseStatus !== 'timeout' &&
        usageRecord.responseStatus !== 'stall'
      ) {
        usageRecord.responseStatus = 'error';
      }
      usageInspector.finalize();
      pipeline.destroy(error);
    });
    if (stallInspector) stallInspector.on('error', (error) => pipeline.destroy(error));

    // =============================================================================
    // CLIENT DISCONNECT DETECTION & UPSTREAM CANCELLATION
    // =============================================================================
    //
    // BACKGROUND — WHY THIS IS HARD ON BUN
    // -------------------------------------
    // Detecting client disconnects in Bun's node:http compatibility layer (which
    // Fastify uses) is deeply broken for streaming POST responses as of Bun 1.3.14.
    // We investigated every standard Node.js mechanism exhaustively:
    //
    //   ✗  request.raw.once('close', ...)  — fires immediately when the POST body
    //        is consumed (a few ms after the request arrives), NOT on client disconnect.
    //        Fastify's own onRequestAbort hook uses this + req.aborted, which is why
    //        Fastify's abort detection also doesn't work here.
    //
    //   ✗  socket.once('close', ...)  — never fires at all for POST requests when
    //        the client disconnects. (Bun open issue #14697: ServerResponse doesn't
    //        emit close event.)
    //
    //   ✗  socket.destroyed  — stays false indefinitely even after the client is gone.
    //
    //   ✗  res.write() EPIPE  — Bun silently swallows write failures; writes appear
    //        to succeed even when the client TCP connection is long dead. No EPIPE,
    //        no ECONNRESET, nothing. (Confirmed in Bun issue #25919, still reproducible
    //        on Bun 1.3.14 for the streaming proxy case.)
    //
    //   ✗  reply.raw.destroyed  — undefined (property doesn't exist on Bun's
    //        ServerResponse implementation).
    //
    // For reference, Bun.serve() (the native HTTP server) DOES correctly fire
    // request.signal abort on disconnect. But Fastify runs on node:http, not
    // Bun.serve(), so we can't use that here without a much larger refactor.
    //
    // DEFERRED SOCKET-CLOSE SIGNAL — bunHandle.closed
    // -------------------------------------------------
    // Bun's Node.js Socket exposes its internal TCP handle under Symbol(handle).
    // Its .closed flag is useful telemetry, but Codex Responses Lite traffic has
    // shown that it is not reliable enough to abort an upstream stream by itself.
    // We log the observation and wait for a confirmed stream error or timeout.
    //
    // Track: https://github.com/oven-sh/bun/issues/25919
    //        https://github.com/oven-sh/bun/issues/14697
    //
    // CANCELLATION CHAIN — WHY nodeStream.destroy() IS REQUIRED
    // -----------------------------------------------------------
    // The stream pipeline is:
    //
    //   fetch response body  (Web ReadableStream)
    //       ↓  Readable.fromWeb()
    //   nodeStream           (Node.js Readable)
    //       ↓  .pipe()
    //   pipeline / usageInspector  (Node.js Transform/Writable)
    //       ↓  reply.send()
    //   HTTP response to client
    //
    // When a client disconnects, we need to cancel the upstream fetch so we stop
    // consuming tokens and burning API quota. Simply calling pipeline.destroy()
    // (the downstream end) does NOT propagate cancel() back through Readable.fromWeb()
    // to the underlying Web ReadableStream — the upstream fetch keeps running.
    //
    // Calling nodeStream.destroy() (the source Node Readable) DOES cause
    // Readable.fromWeb() to call cancel() on the Web ReadableStream, which aborts
    // the underlying fetch. We verified this with isolated test scripts.
    //
    // We also call abortController.abort() as belt-and-suspenders, since the fetch
    // was initiated with that signal.
    //
    // TIMEOUT ABORTS HAVE THE SAME BUG
    // ---------------------------------
    // abortController.abort() alone (whether triggered by a timeout or anything else)
    // also does NOT stop an already-in-progress Readable.fromWeb() read loop. The
    // abort signal is consumed by fetch() at call time; aborting it afterwards has
    // no effect on the streaming body read. nodeStream.destroy() is required in all
    // cases. We wire abortController.signal's 'abort' event to onDisconnect() so
    // that route-level timeout wiring automatically flows through the correct
    // cancellation path with no further changes needed here. See test-timeout-*.ts.
    // =============================================================================
    let disconnected = false;
    let disconnectPoll: ReturnType<typeof setInterval> | null = null;

    const rawSocket = (request.raw as any)?.socket;
    const symHandle = rawSocket
      ? Object.getOwnPropertySymbols(rawSocket).find((s) => s.toString() === 'Symbol(handle)')
      : undefined;
    const bunHandle = symHandle ? (rawSocket as any)[symHandle] : null;
    const deferSocketClose = usageRecord.incomingApiType === 'responses:lite';

    const onDisconnect = (source: string) => {
      if (disconnected) return;
      disconnected = true;
      // Determine if this is a timeout by checking the source string OR the abort
      // reason. When wireUpstreamTimeout fires, it calls abortController.abort(TimeoutError),
      // so the signal listener fires with source='signal.abort' but the reason tells us
      // it was a timeout.
      const isTimeout =
        source.includes('timeout') || abortController?.signal?.reason?.name === 'TimeoutError';
      // Stall detection uses DOMException('TimeoutError') as the abort reason,
      // but we check the reason message for 'stalled' to distinguish from absolute timeout.
      const isStall =
        source === 'stall' ||
        (abortController?.signal?.reason?.name === 'TimeoutError' &&
          abortController?.signal?.reason?.message?.includes('stalled'));
      logger.info(
        `${isStall ? 'Stream stalled' : isTimeout ? 'Upstream timeout' : 'Client disconnected'} for request ${usageRecord.requestId} (detected via ${source}), aborting upstream`
      );
      const timeoutErr = isStall
        ? new DOMException(
            abortController?.signal?.reason?.message || 'Stream stalled',
            'TimeoutError'
          )
        : isTimeout
          ? new DOMException('The operation timed out.', 'TimeoutError')
          : undefined;
      abortController?.abort(timeoutErr);
      // Set responseStatus before destroy so UsageInspector._destroy() sees it.
      if (isStall) {
        usageRecord.responseStatus = 'stall';
        if (usageRecord.provider && usageRecord.selectedModelName) {
          CooldownManager.getInstance().markProviderStallFailure(
            usageRecord.provider,
            usageRecord.selectedModelName,
            abortController?.signal?.reason?.message || 'Stream stalled'
          );
        }
      } else if (isTimeout) {
        usageRecord.responseStatus = 'timeout';
      }
      // Flush both debug captures BEFORE tearing the pipeline down: a
      // cancelled web TransformStream never runs its flush(), so the
      // raw/transformed taps' 'end' handlers never fire on a real
      // disconnect/timeout/stall — without this, the snapshots would never
      // be written and UsageInspector._destroy's usage fallback would find
      // nothing (cancelled/timeout records finalized with zero tokens).
      // finalize() is synchronous and idempotent (a later natural 'end' is a
      // no-op), and it must run before pipeline.destroy(), which invokes
      // UsageInspector._destroy synchronously.
      rawDebugLogging.finalize();
      transformedDebugLogging.finalize();
      // Destroy without passing the error — calling .destroy(err) causes Node.js to
      // emit 'error' on the stream, which becomes an uncaught exception since
      // these streams don't have error listeners. The cancellation still works:
      // nodeStream.destroy() triggers Readable.fromWeb → cancel() on the upstream
      // fetch body, and _destroy reads the status we already set on usageRecord.
      nodeStream.destroy(); // cancels the upstream fetch via Readable.fromWeb → cancel()
      pipeline.destroy();
    };

    if (abortController) {
      // Wire the abort signal so that timeout aborts also trigger
      // nodeStream.destroy(). abortController.abort() alone does NOT stop an
      // already-in-progress Readable.fromWeb() read loop — the same root cause as
      // the client-disconnect bug. This listener ensures any abort reason goes through
      // the correct cancellation path. The timeout is wired via wireUpstreamTimeout()
      // in the route handler, which calls abortController.abort() when the timeout
      // fires so this listener detects it. The pipeline.on('error') handler also
      // catches TimeoutErrors that propagate through the stream as a belt-and-suspenders.
      // See test-timeout-signal-listener.ts and utils/timeout.ts.
      abortController.signal.addEventListener('abort', () => onDisconnect('signal.abort'), {
        once: true,
      });

      // Record a socket-close observation, but do not abort on it alone.
      disconnectPoll = setInterval(() => {
        if (bunHandle?.closed) {
          if (deferSocketClose) {
            logger.info(
              `Socket close observed for request ${usageRecord.requestId} ` +
                '(source=bunHandle.closed); deferring upstream cancellation'
            );
            if (disconnectPoll) {
              clearInterval(disconnectPoll);
              disconnectPoll = null;
            }
          } else {
            onDisconnect('bunHandle.closed');
          }
        }
        if (pipeline.destroyed || pipeline.readableEnded) {
          if (disconnectPoll) {
            clearInterval(disconnectPoll);
            disconnectPoll = null;
          }
        }
      }, 250);
    }

    let disconnectWiringCleanedUp = false;
    const cleanupDisconnectWiring = () => {
      if (disconnectWiringCleanedUp) return;
      disconnectWiringCleanedUp = true;
      if (disconnectPoll) {
        clearInterval(disconnectPoll);
        disconnectPoll = null;
      }
      if (stallInspector) {
        usageStorage.deregisterInFlight(usageRecord.requestId!);
      }
    };

    pipeline.once('end', cleanupDisconnectWiring);
    pipeline.once('close', () => {
      if (!pipeline.readableEnded) onDisconnect('pipeline.close');
      cleanupDisconnectWiring();
    });

    pipeline.on('error', (err: any) => {
      // Belt-and-suspenders: catch any write errors that do surface (e.g. if Bun
      // ever fixes EPIPE propagation, or on non-Bun runtimes).
      const code = err?.code;
      const isTimeout =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        err?.message?.includes('timeout') ||
        err?.message?.includes('aborted');
      if (
        code === 'EPIPE' ||
        code === 'ECONNRESET' ||
        code === 'ERR_STREAM_DESTROYED' ||
        isTimeout
      ) {
        onDisconnect(isTimeout ? 'pipeline.error.timeout' : 'pipeline.error.' + code);
      }
      cleanupDisconnectWiring(); // also deregisters stallInspector
      // Restore debug mode on error
      if (shouldEstimateTokens && !wasDebugEnabled) {
        debugManager.setEnabled(false);
      }
    });

    // Restore debug mode on normal end
    if (shouldEstimateTokens && !wasDebugEnabled) {
      pipeline.on('end', () => {
        debugManager.setEnabled(false);
      });
    }
    // --- end disconnect wiring ---

    usageRecord.responseStatus = 'success';

    // Fastify natively supports sending ReadableStream as the response body
    return reply.send(pipeline);
  } else {
    // --- Scenario B: Non-Streaming (Unary) Response ---
    const includePlaygroundRouting = shouldIncludePlaygroundRouting(request);
    const playgroundRouting = includePlaygroundRouting
      ? {
          requestId: usageRecord.requestId,
          ...unifiedResponse.plexus,
        }
      : undefined;

    // Snapshot routing metadata before stripping internal plexus state: the
    // synthetic-safeguard gate below needs the canonical alias and outgoing
    // API type, both of which live on `plexus`.
    const plexusSnapshot = unifiedResponse.plexus
      ? {
          canonicalModel: unifiedResponse.plexus.canonicalModel,
          apiType: unifiedResponse.plexus.apiType,
        }
      : undefined;
    const bypassSnapshot = unifiedResponse.bypassTransformation;
    const clientErrorSnapshot = unifiedResponse.clientError;
    const toolCallsSnapshot = unifiedResponse.tool_calls;

    // Remove internal plexus metadata before sending to client
    if (unifiedResponse.plexus) {
      delete (unifiedResponse as any).plexus;
    }

    let responseBody;
    if (bypassSnapshot && unifiedResponse.rawResponse) {
      responseBody = unifiedResponse.rawResponse;
    } else {
      // Transform path: set unifiedResponse.model to the requested alias so
      // formatResponse emits it (the upstream slug stays in plexus/upstreamModel).
      if (clientModelName) {
        unifiedResponse.model = clientModelName;
      }
      // Re-format the unified JSON body to match the client's expected API format
      responseBody = await clientTransformer.formatResponse(unifiedResponse);
    }
    // Bypass (pass-through) returns raw provider bytes; overwrite the model
    // field(s) so the client sees the name it requested, not the upstream slug.
    // Only overwrite fields that already exist — don't inject `modelVersion`
    // into Messages/Chat/Responses bodies or `model` into Gemini bodies.
    // Shallow-clone so the raw debug snapshot (which stores this object by
    // reference) keeps the model the provider actually returned.
    if (
      clientModelName &&
      responseBody &&
      typeof responseBody === 'object' &&
      !Buffer.isBuffer(responseBody)
    ) {
      const body = { ...(responseBody as Record<string, unknown>) };
      if (body.model !== undefined && clientModelName !== body.model) {
        body.model = clientModelName;
      }
      if (body.modelVersion !== undefined && clientModelName !== body.modelVersion) {
        body.modelVersion = clientModelName;
      }
      responseBody = body;
    }
    // Synthetic safeguard approval: Messages clients on opted-in aliases
    // routed to translated targets get `evaluated`/`not_flagged` + explanation.
    // Native/bypass responses keep their upstream verdict verbatim.
    if (
      apiType === 'messages' &&
      responseBody &&
      typeof responseBody === 'object' &&
      !Array.isArray(responseBody) &&
      (responseBody as { safeguard_results?: unknown }).safeguard_results === undefined
    ) {
      const requestedSafeguardTypes = getRequestedSafeguardTypes(originalRequest);
      if (
        shouldSynthesizeSafeguards({
          incomingApiType: apiType,
          originalBody: originalRequest,
          aliasToggle: resolveSyntheticSafeguardToggle(plexusSnapshot?.canonicalModel),
          outgoingApiType: plexusSnapshot?.apiType,
          bypassTransformation: bypassSnapshot,
          hasClientError: !!clientErrorSnapshot,
          hasExistingResults: false,
        })
      ) {
        (responseBody as { safeguard_results?: unknown }).safeguard_results =
          buildSyntheticSafeguardResults(
            collectUnifiedToolIds(toolCallsSnapshot),
            requestedSafeguardTypes
          );
      }
    }
    if (playgroundRouting && responseBody && typeof responseBody === 'object') {
      responseBody.plexus = playgroundRouting;
    }

    try {
      if (onResponse) await onResponse(responseBody);
    } catch (error) {
      // The route owns the error record; populate it with the consumed provider
      // usage without saving it here a second time.
      try {
        await finalizeUsage(
          usageRecord,
          unifiedResponse,
          usageStorage,
          startTime,
          pricing,
          providerDiscount,
          quotaEnforcer,
          keyName,
          { responseStatus: 'error', updatePerformanceMetrics: false, saveRequest: false },
          costAttribution
        );
      } finally {
        debugManager.flush(usageRecord.requestId!);
        if (shouldEstimateTokens && !wasDebugEnabled) debugManager.setEnabled(false);
      }
      throw error;
    }

    // Capture transformed response for debugging
    DebugManager.getInstance().addTransformedResponse(usageRecord.requestId!, responseBody);
    DebugManager.getInstance().flush(usageRecord.requestId!);

    // Restore debug mode after a non-streaming response. Mirrors the restore
    // in the streaming path's pipeline 'error'/'end' handlers above — without
    // this, the temporary global enable for token estimation (above) would
    // never be turned back off for unary responses, leaving debug capture
    // stuck on for every subsequent request.
    if (shouldEstimateTokens && !wasDebugEnabled) {
      debugManager.setEnabled(false);
    }

    // Record the usage.
    const { payload, isJsonString } = prepareUnaryResponsePayload(usageRecord, responseBody);
    finalizeUsage(
      usageRecord,
      unifiedResponse,
      usageStorage,
      startTime,
      pricing,
      providerDiscount,
      quotaEnforcer,
      keyName,
      undefined,
      costAttribution
    );

    logger.debug(`Outgoing ${apiType} Response`, responseBody);
    if (isJsonString) {
      reply.header('Content-Type', 'application/json; charset=utf-8');
    }
    return reply.send(payload);
  }
}

/**
 * finalizeUnaryUsage
 *
 * Helper to capture token usage, calculate costs, and persist usage records
 * specifically for non-streaming (unary) responses.
 */
async function finalizeUsage(
  usageRecord: Partial<UsageRecord>,
  unifiedResponse: UnifiedChatResponse,
  usageStorage: UsageStorageService,
  startTime: number,
  pricing: any,
  providerDiscount: any,
  quotaEnforcer?: QuotaEnforcer,
  keyName?: string,
  options: {
    responseStatus?: 'success' | 'error';
    updatePerformanceMetrics?: boolean;
    saveRequest?: boolean;
  } = {},
  costAttribution?: CostAttribution
) {
  // Capture token usage if available in the response
  if (unifiedResponse.usage) {
    usageRecord.tokensInput = unifiedResponse.usage.input_tokens;
    usageRecord.tokensOutput = unifiedResponse.usage.output_tokens;
    usageRecord.tokensCached = unifiedResponse.usage.cached_tokens;
    usageRecord.tokensCacheWrite = unifiedResponse.usage.cache_creation_tokens;
    usageRecord.tokensReasoning = unifiedResponse.usage.reasoning_tokens;
  }

  // Capture response metadata
  usageRecord.toolCallsCount = unifiedResponse.tool_calls?.length ?? null;
  usageRecord.toolNames = unifiedResponse.tool_calls?.length
    ? JSON.stringify(unifiedResponse.tool_calls.map((call) => call.function.name))
    : null;
  usageRecord.finishReason =
    unifiedResponse.clientError?.code ?? unifiedResponse.finishReason ?? null;

  // Finalize costs and duration
  calculateCosts(usageRecord, pricing, providerDiscount, costAttribution);

  // Override with provider-reported cost if available in the raw response
  // (e.g. from SSE `: cost` comments or provider response payloads)
  const debugManager = DebugManager.getInstance();
  const reconstructed = debugManager.getReconstructedRawResponse(usageRecord.requestId!);
  if (reconstructed?.providerReportedCost) {
    applyProviderReportedCost(usageRecord, reconstructed.providerReportedCost);
    if (reconstructed?.usage) {
      const usageCostDetails = extractUsageCostDetails(reconstructed.usage);
      if (usageCostDetails) {
        logger.debug(
          `[ProviderCost] Both SSE :cost and usage.cost_details present for ${usageRecord.requestId}; ` +
            `SSE value ($${usageRecord.providerReportedCost}) takes priority over cost_details total ($${usageCostDetails.total_cost})`
        );
      }
    }
  }

  // Also check for cost_details in the usage block (some providers embed costs there)
  if (!usageRecord.providerReportedCost && reconstructed?.usage) {
    const usageCostDetails = extractUsageCostDetails(reconstructed.usage);
    if (usageCostDetails) {
      applyUsageCostDetails(usageRecord, usageCostDetails);
    }
  }
  usageRecord.responseStatus = options.responseStatus ?? 'success';
  usageRecord.durationMs = Date.now() - startTime;

  // Populate performance metrics
  const outputTokens = usageRecord.tokensOutput || 0;
  const reasoningTokens = usageRecord.tokensReasoning || 0;
  const totalOutputTokens = outputTokens + reasoningTokens;
  usageRecord.ttftMs = usageRecord.durationMs; // For unary, TTFT equals full duration
  if (totalOutputTokens > 0 && usageRecord.durationMs > 0) {
    usageRecord.tokensPerSec = (totalOutputTokens / usageRecord.durationMs) * 1000;
  }

  // Use provider-reported energy if available (e.g. Neuralwatt SSE comments)
  if (reconstructed?.providerReportedEnergy?.energy_kwh != null) {
    const energyKwh = Number(reconstructed.providerReportedEnergy.energy_kwh);
    if (!isNaN(energyKwh) && energyKwh >= 0) {
      usageRecord.kwhUsed = Number(energyKwh.toFixed(10));
    }
  }

  // Persist usage record to database
  if (options.saveRequest !== false) await usageStorage.saveRequest(usageRecord as UsageRecord);

  // Update the performance sliding window for future routing decisions
  if (
    options.updatePerformanceMetrics !== false &&
    usageRecord.provider &&
    usageRecord.selectedModelName
  ) {
    await usageStorage.updatePerformanceMetrics(
      usageRecord.provider,
      usageRecord.selectedModelName,
      usageRecord.canonicalModelName ?? null,
      usageRecord.durationMs,
      totalOutputTokens > 0 ? totalOutputTokens : null,
      usageRecord.durationMs,
      usageRecord.requestId!
    );
  }

  // Record quota usage after costs are calculated — against the FINAL
  // attempt's resolved provider/model, not necessarily the candidate that
  // was selected before failover.
  if (quotaEnforcer && keyName) {
    await recordQuotaUsage(
      keyName,
      usageRecord.finalAttemptProvider,
      usageRecord.finalAttemptModel,
      {
        tokensInput: usageRecord.tokensInput,
        tokensOutput: usageRecord.tokensOutput,
        tokensCached: usageRecord.tokensCached,
        tokensCacheWrite: usageRecord.tokensCacheWrite,
        tokensReasoning: usageRecord.tokensReasoning,
        costTotal: usageRecord.costTotal,
      },
      quotaEnforcer
    );
  }
}
