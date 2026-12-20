/**
 * Inference recorder shared by the agy TLS proxy. Mirrors the lifecycle the `/raw` route
 * performs inline (usage row, debug trace, live in-flight progress, errors), for Cloud Code
 * inference requests only. Everything else is forwarded unrecorded (`beginRecording` returns null).
 */
/* eslint-disable @typescript-eslint/no-floating-promises */
import type { PassThrough } from 'node:stream';

import type { UsageRecord } from '../../types/usage';
import { calculateCosts } from '../../utils/calculate-costs';
import { sanitizeHeaders } from '../../utils/sanitize-headers';
import { DEFAULT_STALL_CONFIG } from '../../utils/stall';
import { normalizeGeminiUsage } from '../../utils/usage-normalizer';
import { DebugLoggingInspector } from '../inspectors/debug-logging';
import { applyByteStats, StallInspector } from '../inspectors/stall-inspector';
import { DebugManager } from '../observability/debug-manager';
import type { UsageStorageService } from '../observability/usage-storage';
import {
  type CloudCodeRequest,
  type CloudCodeSseUnwrapper,
  createCloudCodeSseUnwrapper,
  decodeContentEncoding,
  formatWireBody,
  isInferenceRequest,
  parseCloudCodeRequest,
  summarizeCloudCodeResponse,
  unwrapUnaryCloudCodeResponse,
} from './cloudcode';
import {
  AGY_API_KEY_LABEL,
  AGY_PROVIDER_SLUG,
  type AgyPricingRule,
  type BeginRecording,
  type ProxiedRequestInfo,
  type RequestRecording,
} from './types';

const GEMINI_THINKING_LEVELS: Record<string, true> = {
  minimal: true,
  low: true,
  medium: true,
  high: true,
};

/**
 * Maps Gemini `thinkingConfig` to the usage column vocabulary. The shared reasoning helper
 * reads Anthropic/OpenAI shapes, so Gemini gets its own mapping here.
 */
function geminiReasoningEffort(thinking: Record<string, unknown> | null): string | null {
  if (!thinking) return null;
  const level =
    typeof thinking.thinkingLevel === 'string' ? thinking.thinkingLevel.toLowerCase() : '';
  if (GEMINI_THINKING_LEVELS[level]) return level;
  if (typeof thinking.thinkingBudget === 'number') {
    if (thinking.thinkingBudget === 0) return 'off';
    if (thinking.thinkingBudget < 0) return 'auto';
    return 'on';
  }
  if (thinking.includeThoughts === true) return 'on';
  return null;
}

function sseFrame(inner: Record<string, unknown>): string {
  return `data: ${JSON.stringify(inner)}\n\n`;
}

function parseErrorBody(bytes: Uint8Array): unknown {
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const MAX_WIRE_CAPTURE_BYTES = 10 * 1024 * 1024;

class AgyInferenceRecording implements RequestRecording {
  private readonly requestId = crypto.randomUUID();
  private readonly startTime = Date.now();
  private readonly isStreamed: boolean;
  private readonly record: Partial<UsageRecord>;
  private readonly debugManager = DebugManager.getInstance();
  private readonly debugInspector: DebugLoggingInspector;
  private readonly sink: PassThrough;
  private readonly stall: StallInspector;
  private readonly sse: CloudCodeSseUnwrapper | null;
  private readonly headers: Headers;
  private readonly path: string;

  private request: CloudCodeRequest | null = null;
  private status: number | null = null;
  private responseHeaders: Headers = new Headers();
  private readonly responseChunks: Uint8Array[] = [];
  private settled = false;
  private debugStarted = false;
  private firstChunkSeen = false;
  private readonly wireResponseChunks: Uint8Array[] = [];
  private wireResponseBytes = 0;
  private contentEncoding: string | null = null;

  constructor(
    private readonly usageStorage: UsageStorageService,
    info: ProxiedRequestInfo,
    private readonly getPricingRules: () => Promise<AgyPricingRule[]>
  ) {
    this.path = info.path;
    this.headers = info.headers;
    this.isStreamed = info.path.includes('streamGenerateContent');
    this.sse = this.isStreamed ? createCloudCodeSseUnwrapper() : null;

    this.record = {
      requestId: this.requestId,
      date: new Date(this.startTime).toISOString(),
      sourceIp: info.sourceIp,
      apiKey: AGY_API_KEY_LABEL,
      attribution: null,
      incomingApiType: 'raw',
      outgoingApiType: 'raw',
      provider: AGY_PROVIDER_SLUG,
      incomingModelAlias: null,
      selectedModelName: null,
      attemptCount: 1,
      finalAttemptProvider: AGY_PROVIDER_SLUG,
      finalAttemptModel: null,
      allAttemptedProviders: JSON.stringify([AGY_PROVIDER_SLUG]),
      startTime: this.startTime,
      isStreamed: this.isStreamed,
      isPassthrough: false,
      isRaw: true,
      requestMethod: info.method,
      requestPath: info.path,
      responseStatus: 'pending',
    };
    this.usageStorage.emitStartedAsync(this.record);

    // The debug log starts once the request body arrives (or at the response head), so the
    // trace holds the wire request exactly as sent.

    // Feeds the existing Gemini reconstruction. Raw mode keeps the reconstructed snapshot
    // for usage extraction. The sink is drained so writes flow without a consumer.
    this.debugInspector = new DebugLoggingInspector(this.requestId, 'raw');
    this.sink = this.debugInspector.createInspector('gemini');
    this.sink.resume();

    // Live byte counts for the Logs page (pending rows show KB and KB/s). Counts only; never aborts.
    this.stall = new StallInspector(this.requestId, DEFAULT_STALL_CONFIG, new AbortController());
    this.stall.setProgressApiType('gemini');
    this.usageStorage.registerInFlight(this.requestId, this.stall, null, this.isStreamed, {
      provider: AGY_PROVIDER_SLUG,
      model: this.record.selectedModelName ?? null,
      incomingApiType: 'raw',
      outgoingApiType: 'raw',
      isPassthrough: false,
    });
    this.stall.resume();
  }

  /** Debug traces hold wire data: the request body and response bytes exactly as forwarded. */
  private startDebug(wireRequest: unknown): void {
    if (this.debugStarted) return;
    this.debugStarted = true;
    this.debugManager.startLog(
      this.requestId,
      wireRequest,
      sanitizeHeaders(Object.fromEntries(this.headers))
    );
    this.debugManager.setProviderForRequest(this.requestId, AGY_PROVIDER_SLUG);
  }

  onRequestBody(body: Uint8Array): void {
    const requestEncoding = this.headers.get('content-encoding');
    const wireRequest = formatWireBody(body, requestEncoding);
    this.startDebug(wireRequest);
    this.debugManager.addTransformedRequest(this.requestId, wireRequest);
    const decoded = decodeContentEncoding(body, requestEncoding);
    const parsed = decoded ? parseCloudCodeRequest(decoded) : null;
    if (!parsed) return;
    this.request = parsed;

    const reasoningEffort = geminiReasoningEffort(parsed.thinkingConfig);
    Object.assign(this.record, {
      incomingModelAlias: parsed.model,
      selectedModelName: parsed.model,
      finalAttemptModel: parsed.model,
      clientRequestId: parsed.clientRequestId,
      messageCount: parsed.messageCount,
      toolsDefined: parsed.toolsDefined,
      reasoningEffort,
    });
    this.usageStorage.emitUpdatedAsync({
      requestId: this.requestId,
      provider: AGY_PROVIDER_SLUG,
      incomingModelAlias: parsed.model,
      selectedModelName: parsed.model,
      finalAttemptModel: parsed.model,
      clientRequestId: parsed.clientRequestId,
      messageCount: parsed.messageCount,
      toolsDefined: parsed.toolsDefined,
      reasoningEffort,
    });

    this.debugManager.setModelAliasForRequest(
      this.requestId,
      parsed.model,
      wireRequest,
      sanitizeHeaders(Object.fromEntries(this.headers))
    );
  }

  onResponseHead(status: number, headers: Headers): void {
    this.startDebug({ method: this.record.requestMethod, path: this.path });
    this.status = status;
    this.responseHeaders = headers;
    this.contentEncoding = headers.get('content-encoding');
    this.debugManager.addResponseMeta(this.requestId, status, Object.fromEntries(headers));
  }

  onResponseChunk(chunk: Uint8Array): void {
    if (chunk.byteLength > 0 && !this.firstChunkSeen) {
      this.firstChunkSeen = true;
      if (this.isStreamed) {
        this.record.ttftMs = Date.now() - this.startTime;
      }
    }
    if (this.wireResponseBytes < MAX_WIRE_CAPTURE_BYTES) {
      this.wireResponseChunks.push(chunk);
      this.wireResponseBytes += chunk.byteLength;
    }
    this.stall.write(chunk);
    // Compressed bodies are buffered whole and decoded at the end, for parsing only.
    if (this.contentEncoding || (this.status !== null && this.status >= 400) || !this.sse) {
      this.responseChunks.push(chunk);
      return;
    }
    for (const inner of this.sse.push(chunk)) this.sink.write(sseFrame(inner));
  }

  async finish(): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    const endTime = Date.now();
    const status = this.status ?? 0;
    const isError = status >= 400;

    if (!isError) {
      if (this.sse) {
        if (this.responseChunks.length > 0) {
          const body = this.decodedResponseBody();
          for (const inner of this.sse.push(body)) this.sink.write(sseFrame(inner));
        }
        for (const inner of this.sse.end()) this.sink.write(sseFrame(inner));
      } else if (this.responseChunks.length > 0) {
        const inner = unwrapUnaryCloudCodeResponse(this.decodedResponseBody());
        if (inner) this.sink.write(sseFrame(inner));
      }
    }
    this.sink.end();
    this.debugInspector.finalize();
    this.saveWireResponse();

    if (isError) {
      this.usageStorage.saveError(
        this.requestId,
        new Error(`Upstream HTTP ${status}`),
        {
          apiType: 'raw',
          provider: AGY_PROVIDER_SLUG,
          path: this.path,
          statusCode: status,
          providerResponse:
            this.responseChunks.length > 0 ? parseErrorBody(this.decodedResponseBody()) : null,
          providerResponseHeaders: Object.fromEntries(this.responseHeaders),
        },
        null
      );
    }

    const reconstructed = this.debugManager.getReconstructedRawResponse(this.requestId);
    if (!isError && reconstructed) {
      if (reconstructed.usageMetadata) {
        const usage = normalizeGeminiUsage(reconstructed.usageMetadata);
        Object.assign(this.record, {
          tokensInput: usage.input_tokens,
          tokensOutput: usage.output_tokens,
          tokensCached: usage.cached_tokens,
          tokensCacheWrite: usage.cache_creation_tokens,
          tokensReasoning: usage.reasoning_tokens,
        });
      }
      const summary = summarizeCloudCodeResponse(reconstructed);
      Object.assign(this.record, {
        upstreamModel:
          typeof reconstructed.modelVersion === 'string' ? reconstructed.modelVersion : null,
        toolCallsCount: summary.toolCallsCount,
        finishReason: summary.finishReason,
      });
    }

    await this.applyCosts();
    this.record.durationMs = endTime - this.startTime;
    if (!this.isStreamed) {
      this.record.ttftMs = this.record.durationMs;
    }
    const totalOutputTokens = (this.record.tokensOutput ?? 0) + (this.record.tokensReasoning ?? 0);
    if (totalOutputTokens > 0 && this.record.durationMs > 0) {
      const generationMs = this.isStreamed
        ? this.record.durationMs - (this.record.ttftMs ?? 0)
        : this.record.durationMs;
      this.record.tokensPerSec = generationMs > 0 ? (totalOutputTokens / generationMs) * 1000 : 0;
    }
    this.record.responseStatus = status < 400 ? 'success' : `HTTP ${status}`;
    applyByteStats(this.record, this.stall);
    this.usageStorage.saveRequest(this.record as UsageRecord);
    this.debugManager.flush(this.requestId);
    this.usageStorage.deregisterInFlight(this.requestId);
    this.stall.end();
  }

  async fail(kind: 'cancelled' | 'error', error?: unknown): Promise<void> {
    if (this.settled) return;
    this.settled = true;

    this.sink.end();
    this.debugInspector.finalize();
    this.saveWireResponse();

    this.record.durationMs = Date.now() - this.startTime;
    this.applyZeroCosts();
    applyByteStats(this.record, this.stall);
    if (kind === 'cancelled') {
      this.record.responseStatus = 'cancelled';
      this.usageStorage.saveRequest(this.record as UsageRecord);
    } else {
      this.record.responseStatus = 'error';
      this.usageStorage.saveError(
        this.requestId,
        error ?? new Error('Upstream request failed'),
        { apiType: 'raw', provider: AGY_PROVIDER_SLUG, path: this.path, statusCode: 502 },
        null
      );
      this.usageStorage.saveRequest(this.record as UsageRecord);
    }
    this.debugManager.flush(this.requestId);
    this.usageStorage.deregisterInFlight(this.requestId);
    this.stall.destroy();
  }

  /** Response body for parsing: decoded when compressed, empty if it cannot be decoded. */
  private decodedResponseBody(): Uint8Array {
    const raw = Buffer.concat(this.responseChunks);
    return decodeContentEncoding(raw, this.contentEncoding) ?? new Uint8Array();
  }

  /** Replaces the inspector's unwrapped events with the bytes that crossed the wire. */
  private saveWireResponse(): void {
    if (this.wireResponseChunks.length === 0) return;
    const wire = formatWireBody(Buffer.concat(this.wireResponseChunks), this.contentEncoding);
    const truncated = this.wireResponseBytes >= MAX_WIRE_CAPTURE_BYTES;
    if (typeof wire === 'string') {
      this.debugManager.addRawResponse(
        this.requestId,
        truncated ? `${wire}\n\n[DEBUG OUTPUT TRUNCATED - Exceeded 10MB limit]` : wire
      );
      return;
    }
    this.debugManager.addRawResponse(this.requestId, truncated ? { ...wire, truncated } : wire);
  }

  /** Failed or cancelled requests carry no usage, so costs are recorded as zero. */
  private applyZeroCosts(): void {
    Object.assign(this.record, {
      costInput: 0,
      costOutput: 0,
      costCached: 0,
      costCacheWrite: 0,
      costTotal: 0,
      costSource: 'default',
    });
  }

  /** Prices usage with the first rule matching the requested model; no match leaves zero costs. */
  private async applyCosts(): Promise<void> {
    this.applyZeroCosts();
    const model = this.record.selectedModelName;
    if (!model) return;
    const rules = await this.getPricingRules();
    const rule = rules.find((r) => new RegExp(r.pattern).test(model));
    if (!rule) return;
    // Gemini reports thinking tokens separately from candidates; they bill at the output rate.
    const billable = {
      ...this.record,
      tokensOutput: (this.record.tokensOutput ?? 0) + (this.record.tokensReasoning ?? 0),
    };
    calculateCosts(billable, rule.pricing);
    Object.assign(this.record, {
      costInput: billable.costInput,
      costOutput: billable.costOutput,
      costCached: billable.costCached,
      costCacheWrite: billable.costCacheWrite,
      costTotal: billable.costTotal,
      costSource: billable.costSource,
      costMetadata: billable.costMetadata,
    });
  }
}

/**
 * Creates the recorder the proxy calls per tunneled request. Returns null for anything other than
 * Cloud Code inference, so those requests are forwarded without recording.
 */
export function createInferenceRecorder(
  usageStorage: UsageStorageService,
  getPricingRules: () => Promise<AgyPricingRule[]>
): BeginRecording {
  return (info) => {
    if (!isInferenceRequest(info.host, info.method, info.path)) return null;
    return new AgyInferenceRecording(usageStorage, info, getPricingRules);
  };
}
