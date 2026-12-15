import { logger } from '../../utils/logger';
import { isProviderFaultStreamFailure } from '../../utils/stream-failure';
import type { StallConfig } from '../inspectors/stall-inspector';
import { recordStage } from '../observability/runtime-metrics';

/** Time the default probe waits for the first byte before passing the stream through. */
const FIRST_BYTE_WAIT_MS = 100;
/**
 * Maximum upstream bytes the startup probe retains while waiting for a lifecycle prelude to
 * resolve. Beyond this the prelude is committed and replayed: failover is no longer possible.
 */
const PRELUDE_MAX_BYTES = 256 * 1024;
/**
 * Maximum time the default probe keeps a lifecycle prelude open. The stall-aware path uses the
 * configured TTFB budget instead. Bounds clients waiting on a provider that never resolves.
 */
const PRELUDE_MAX_WAIT_MS = 1_000;
const DATA_OPENING_LENGTH = 64;
const EVENT_NAME_LENGTH = 64;
/** A complete-looking partial data line is probed only while short and at growing offsets. */
const PARTIAL_JSON_MAX_LENGTH = 16 * 1024;
const PARTIAL_JSON_CHECK_STEP = 512;

type StreamProbeResult =
  { ok: true; response: Response } | { ok: false; error: Error; streamStarted: boolean };

type ReadResult = Bun.ReadableStreamDefaultReadResult<Uint8Array>;

type TimedRead =
  { timedOut: true; pending: Promise<ReadResult> } | { timedOut: false; result: ReadResult };

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let totalLength = 0;
  for (const c of chunks) totalLength += c.length;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.length;
  }
  return result;
}

const LIFECYCLE_PRELUDE_EVENT_TYPES: Record<string, true> = {
  'response.created': true,
  'response.in_progress': true,
  'response.queued': true,
  // ChatGPT/Codex backend: moderation metadata sent before any output; nothing visible.
  'response.metadata': true,
};

/** Event types a still-arriving first frame may carry without exposing output to the client. */
const HOLDABLE_EVENT_TYPES: Record<string, true> = {
  ...LIFECYCLE_PRELUDE_EVENT_TYPES,
  'response.failed': true,
  error: true,
};
const HOLDABLE_EVENT_NAMES = Object.keys(HOLDABLE_EVENT_TYPES);

/**
 * Whitespace-free openings of a `data:` payload that is a Responses lifecycle or failure
 * object. MartLLM serializes `response` before `type`; OpenAI serializes `type` first.
 */
const HOLDABLE_DATA_OPENINGS = [
  '{"response":',
  ...HOLDABLE_EVENT_NAMES.map((type) => `{"type":"${type}"`),
];

/**
 * Decodes buffered SSE bytes with every line ending (LF, CRLF, CR) normalized to LF, so a
 * blank line is always `\n\n`. A trailing bare CR is dropped: it may be half of a CRLF whose
 * LF has not arrived yet, and counting it as a line ending would invent a frame boundary.
 */
function decodeSse(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).replace(/\r$/, '').replace(/\r\n?/g, '\n');
}

interface StreamErrorCandidate {
  json: string;
  eventType: string;
}

type JsonObject = Record<string, unknown>;

interface StreamError extends Error {
  isStreamError?: boolean;
  statusCode?: number;
  routingContext?: {
    statusCode: number;
    providerResponse: string;
    cooldownTriggered: boolean;
  };
  cooldownDuration?: number;
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' ? (value as JsonObject) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Turns a parsed stream payload into a retryable stream error. Returns null for normal
 * output chunks and caller-fault `response.failed` events, which must pass through.
 */
function extractStreamError(
  parsed: unknown,
  eventType: string,
  providerText: string
): StreamError | null {
  const root = asObject(parsed);
  if (!root) return null;

  // Normal completion chunks with choices or content blocks are not error payloads
  const choices = root.choices;
  const firstChoice = Array.isArray(choices) ? asObject(choices[0]) : undefined;
  const isNormalChoiceChunk = firstChoice?.delta !== undefined;
  const type = asString(root.type);
  const isNormalAnthropicChunk =
    type === 'message_start' ||
    type === 'content_block_start' ||
    type === 'content_block_delta' ||
    type === 'message_delta' ||
    type === 'message_stop';
  if (isNormalChoiceChunk || isNormalAnthropicChunk) {
    return null;
  }

  const response = asObject(root.response);
  // Caller-fault response.failed (e.g. image_too_large) must pass through: failing over
  // or cooling down the target for it would sideline it for valid traffic.
  if (type === 'response.failed') {
    const responseError = asObject(response?.error);
    const snapshot = response
      ? {
          error: responseError
            ? { code: asString(responseError.code), message: asString(responseError.message) }
            : undefined,
          error_type: asString(response.error_type),
        }
      : null;
    if (!isProviderFaultStreamFailure(snapshot)) return null;
  }
  const errorField = root.error;
  const errorRecord = asObject(errorField);
  const hasErrorProp = errorField !== undefined && errorField !== null;
  const isErrorEvent =
    eventType === 'error' ||
    type === 'error' ||
    asString(root.event) === 'error' ||
    type === 'response.failed';
  const isErrorStatus =
    (typeof root.code === 'number' && root.code >= 400) ||
    (typeof root.status === 'number' && root.status >= 400);
  const rootMessage = asString(root.message);
  const isProviderReturnedError =
    rootMessage === 'Provider returned error' ||
    asString(errorRecord?.message) === 'Provider returned error';

  if (!hasErrorProp && !isErrorEvent && !isErrorStatus && !isProviderReturnedError) {
    return null;
  }

  const nestedError = asObject(response?.error);
  const errorObj = errorRecord ?? nestedError ?? root;
  const meta = asObject(errorObj.metadata) ?? asObject(root.metadata);
  const rawMsg = asString(meta?.raw);
  const message =
    (rawMsg && rawMsg.trim()) ||
    asString(errorObj.message) ||
    rootMessage ||
    (typeof errorField === 'string' ? errorField : 'Stream error from upstream provider');

  let statusCode = 502;
  const errorCode = errorObj.code;
  if (typeof errorCode === 'number') {
    statusCode = errorCode;
  } else if (typeof root.code === 'number') {
    statusCode = root.code;
  } else if (typeof errorObj.status === 'number') {
    statusCode = errorObj.status;
  } else if (typeof errorCode === 'string' && !isNaN(Number(errorCode))) {
    statusCode = Number(errorCode);
  } else if (
    String(message).toLowerCase().includes('rate-limited') ||
    String(message).toLowerCase().includes('rate limit') ||
    errorObj.type === 'rate_limit_error'
  ) {
    statusCode = 429;
  }

  let cooldownDuration: number | undefined;
  const retrySec = meta?.retry_after_seconds ?? meta?.retry_after_seconds_raw;
  if (retrySec !== undefined && retrySec !== null) {
    const sec = typeof retrySec === 'number' ? retrySec : parseFloat(String(retrySec));
    if (Number.isFinite(sec) && sec > 0) {
      cooldownDuration = Math.ceil(sec * 1000);
    }
  }
  if (!cooldownDuration) {
    // OpenRouter nests headers under `error.metadata`; the ChatGPT/Codex backend puts
    // them directly on `error` (`error.headers['retry-after']`).
    const headers = asObject(meta?.headers) ?? asObject(errorObj.headers);
    const headerRetry = headers?.['Retry-After'] || headers?.['retry-after'];
    const headerRetryText =
      typeof headerRetry === 'string' || typeof headerRetry === 'number'
        ? String(headerRetry)
        : undefined;
    if (headerRetryText) {
      const sec = parseFloat(headerRetryText);
      if (Number.isFinite(sec) && sec > 0) {
        cooldownDuration = Math.ceil(sec * 1000);
      }
    }
  }

  const err: StreamError = new Error(String(message));
  err.isStreamError = true;
  err.statusCode = statusCode;
  err.routingContext = {
    statusCode,
    providerResponse: providerText,
    cooldownTriggered: true,
  };
  if (cooldownDuration) {
    err.cooldownDuration = cooldownDuration;
  }

  return err;
}

function parseStreamErrorCandidate(
  candidate: StreamErrorCandidate,
  providerText: string
): Error | null {
  if (!candidate.json || candidate.json === '[DONE]') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.json);
  } catch {
    return null;
  }
  return extractStreamError(parsed, candidate.eventType, providerText);
}

function parseStreamErrorCandidates(
  candidates: StreamErrorCandidate[],
  providerText: string
): Error | null {
  for (const candidate of candidates) {
    const error = parseStreamErrorCandidate(candidate, providerText);
    if (error) return error;
  }
  return null;
}

/**
 * Incrementally decides whether an incomplete first frame may still be a Responses lifecycle
 * or failure frame. Each byte is examined once: event names and the leading `data:` payload
 * (the only parts the decision needs) are captured in bounded buffers.
 */
class FirstFrameHoldState {
  private field = '';
  private kind: 'undecided' | 'event' | 'data' | 'other' = 'undecided';
  private eventName = '';
  private dataText = '';
  private hasData = false;
  private holdableEvent = false;
  private rejected = false;

  reset(): void {
    this.field = '';
    this.kind = 'undecided';
    this.eventName = '';
    this.dataText = '';
    this.hasData = false;
    this.holdableEvent = false;
    this.rejected = false;
  }

  /** Consumes part of a line (no line terminator). */
  feed(segment: string): void {
    if (this.rejected || segment.length === 0) return;

    let index = 0;
    if (this.kind === 'undecided') {
      while (index < segment.length && this.field.length < 6) {
        this.field += segment.charAt(index++);
        if (this.field === 'event:') {
          this.kind = 'event';
          break;
        }
        if (this.field === 'data:') {
          this.kind = 'data';
          this.hasData = true;
          break;
        }
        if (!'event:'.startsWith(this.field) && !'data:'.startsWith(this.field)) {
          this.kind = 'other';
          return;
        }
      }
      if (this.kind === 'undecided') return;
    }

    const rest = segment.slice(index);
    if (!rest) return;
    if (this.kind === 'event') {
      const room = EVENT_NAME_LENGTH - this.eventName.length;
      if (room > 0) this.eventName += rest.slice(0, room);
      if (this.eventName.length >= EVENT_NAME_LENGTH) {
        const name = this.eventName.trim();
        if (!HOLDABLE_EVENT_NAMES.some((type) => type.startsWith(name))) this.rejected = true;
      }
    } else if (this.kind === 'data') {
      this.hasData = true;
      const room = DATA_OPENING_LENGTH - this.dataText.length;
      if (room > 0) this.dataText += rest.slice(0, room);
    }
  }

  /** Finalizes the current line. */
  endLine(): void {
    if (this.kind === 'event') {
      const name = this.eventName.trim();
      if (HOLDABLE_EVENT_TYPES[name] === true) {
        this.holdableEvent = true;
      } else {
        this.rejected = true;
      }
    } else if (this.kind === 'data') {
      this.hasData = true;
    }
    this.field = '';
    this.kind = 'undecided';
    this.eventName = '';
  }

  holdable(): boolean {
    if (this.rejected) return false;
    if (this.holdableEvent) return true;
    if (this.kind === 'event') {
      const name = this.eventName.trim();
      return HOLDABLE_EVENT_NAMES.some((type) => type.startsWith(name));
    }
    if (this.kind === 'undecided' && this.field !== '') {
      return 'event:'.startsWith(this.field) || 'data:'.startsWith(this.field);
    }
    if (this.hasData) {
      const opening = this.dataText.slice(0, DATA_OPENING_LENGTH).replace(/\s/g, '');
      return HOLDABLE_DATA_OPENINGS.some(
        (prefix) => opening.startsWith(prefix) || prefix.startsWith(opening)
      );
    }
    return false;
  }
}

/**
 * Parses a startup SSE prefix incrementally. Frames are dispatched once, as soon as their
 * terminating blank line arrives; the retained payload is bounded by `maxBytes`. Keeping
 * state instead of re-parsing every buffered chunk avoids quadratic prelude work.
 */
class StartupStreamScanner {
  private readonly decoder = new TextDecoder();
  private readonly firstFrame = new FirstFrameHoldState();
  private pendingCarriageReturn = false;
  private atStart = true;
  private partialLine = '';
  private eventType = '';
  private eventTypeAfterData = false;
  private dataLines: string[] = [];
  private sawEvent = false;
  private sawLifecycle = false;
  private onlyLifecycle = true;
  private error: Error | null = null;
  private parseMs = 0;
  private capturedText = '';
  private bytesRead = 0;
  private oversized = false;
  private rawJsonCandidate: boolean | undefined;
  private rawJsonExhausted = false;
  private rawJsonCheckedLength = -1;
  private partialDataCheckedLength = 0;

  constructor(private readonly maxBytes: number) {}

  getError(): Error | null {
    return this.error;
  }

  getParseMs(): number {
    return this.parseMs;
  }

  getOversized(): boolean {
    return this.oversized;
  }

  /** True while the buffered prefix is still a retryable, client-invisible prelude. */
  get preludeOnly(): boolean {
    if (this.sawEvent) return this.sawLifecycle && this.onlyLifecycle;
    return this.firstFrame.holdable();
  }

  push(chunk: Uint8Array): void {
    const consumedBefore = this.bytesRead;
    this.bytesRead += chunk.length;
    if (this.oversized || this.error) return;

    const startedAt = performance.now();
    const remaining = this.maxBytes - consumedBefore;
    const usable = chunk.length > remaining ? chunk.subarray(0, Math.max(0, remaining)) : chunk;
    if (usable.length < chunk.length) this.oversized = true;

    if (usable.length > 0) {
      const text = this.decoder.decode(usable, { stream: true });
      if (text) {
        this.capture(text);
        this.consume(text);
      }
    }
    this.checkPartialDataCandidate();
    this.checkRawJsonCandidate(false);
    this.parseMs += performance.now() - startedAt;
  }

  /** Finalizes a stream that ended without a terminating blank line. */
  finish(): void {
    if (this.error) return;
    if (this.partialLine) {
      const line = this.partialLine;
      this.partialLine = '';
      this.completeLine(line);
    }
    this.checkRawJsonCandidate(true);
  }

  private capture(text: string): void {
    if (this.rawJsonCandidate === undefined) {
      const first = text.search(/\S/);
      if (first !== -1) {
        const char = text.charAt(first);
        this.rawJsonCandidate = char === '{' || char === '[';
      }
    }
    const room = this.maxBytes - this.capturedText.length;
    if (room > 0) this.capturedText += text.slice(0, room);
  }

  private consume(text: string): void {
    // Normalize CR, LF and CRLF line endings to LF. The trailing CR is ambiguous until the
    // next chunk reveals whether its LF follows, so defer it.
    if (this.pendingCarriageReturn) {
      text = text.startsWith('\n') ? '\n' + text.slice(1) : '\n' + text;
      this.pendingCarriageReturn = false;
    }
    if (text.endsWith('\r')) {
      this.pendingCarriageReturn = true;
      text = text.slice(0, -1);
    }
    if (text.indexOf('\r') !== -1) text = text.replace(/\r\n?/g, '\n');

    if (this.atStart && text.length > 0) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      this.atStart = false;
    }

    let start = 0;
    let newline = text.indexOf('\n');
    while (newline !== -1) {
      const segment = text.slice(start, newline);
      this.firstFrame.feed(segment);
      const line = this.partialLine + segment;
      this.partialLine = '';
      this.partialDataCheckedLength = 0;
      this.completeLine(line);
      start = newline + 1;
      newline = text.indexOf('\n', start);
    }
    if (start < text.length) {
      const segment = text.slice(start);
      this.firstFrame.feed(segment);
      if (this.partialLine === '') this.partialDataCheckedLength = 0;
      this.partialLine += segment;
    }
  }

  private completeLine(line: string): void {
    if (line === '') {
      this.dispatchFrame();
      this.firstFrame.reset();
      return;
    }

    this.firstFrame.endLine();

    const colon = line.indexOf(':');
    if (colon <= 0) return;
    const field = line.slice(0, colon);
    const rawValue = line.slice(colon + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    if (field === 'event') {
      this.eventType = value.trim();
      if (this.dataLines.length > 0) this.eventTypeAfterData = true;
    } else if (field === 'data') {
      const data = value.trim();
      this.dataLines.push(data);
      this.checkErrorCandidate(data, this.eventType);
    }
  }

  private dispatchFrame(): void {
    if (this.dataLines.length > 0) {
      this.sawEvent = true;
      const joined = this.dataLines.join('\n');
      let type: unknown;
      try {
        type = JSON.parse(joined)?.type;
      } catch {
        type = undefined;
      }
      if (typeof type === 'string' && LIFECYCLE_PRELUDE_EVENT_TYPES[type] === true) {
        this.sawLifecycle = true;
      } else {
        this.onlyLifecycle = false;
      }

      if (this.eventTypeAfterData) {
        for (const data of this.dataLines) this.checkErrorCandidate(data, this.eventType);
      }
      if (this.dataLines.length > 1) {
        this.checkErrorCandidate(joined, this.eventType);
      }
    }
    this.eventType = '';
    this.eventTypeAfterData = false;
    this.dataLines = [];
  }

  private checkErrorCandidate(json: string, eventType: string): void {
    if (this.error || !json || json === '[DONE]') return;
    const error = parseStreamErrorCandidate({ json, eventType }, this.capturedText);
    if (error) this.error = error;
  }

  /**
   * Providers sometimes end a one-line error payload without its trailing newline. Check a
   * data line that already forms a complete JSON value as soon as its closing brace arrives.
   */
  private checkPartialDataCandidate(): void {
    if (this.error || !this.partialLine.startsWith('data:')) return;
    const length = this.partialLine.length;
    if (length > PARTIAL_JSON_MAX_LENGTH) return;
    if (
      this.partialDataCheckedLength > 0 &&
      length - this.partialDataCheckedLength < PARTIAL_JSON_CHECK_STEP
    ) {
      return;
    }
    const last = this.partialLine.charAt(length - 1);
    if (last !== '}' && last !== ']') return;
    this.partialDataCheckedLength = length;
    this.checkErrorCandidate(this.partialLine.slice(5).trim(), this.eventType);
  }

  /**
   * Handles providers that send an HTTP 200 JSON error body instead of SSE. Only a complete
   * top-level JSON document ending in `}`/`]` is parsed; once one parses, later concatenated
   * documents (NDJSON) are not re-parsed as a whole.
   */
  private checkRawJsonCandidate(force: boolean): void {
    if (this.rawJsonCandidate !== true || this.rawJsonExhausted || this.error) return;
    const text = this.capturedText.trim();
    if (text.length === 0 || text.length === this.rawJsonCheckedLength) return;
    if (
      !force &&
      this.rawJsonCheckedLength > 0 &&
      text.length - this.rawJsonCheckedLength < PARTIAL_JSON_CHECK_STEP
    ) {
      return;
    }
    const last = text.charAt(text.length - 1);
    if (last !== '}' && last !== ']') return;

    this.rawJsonCheckedLength = text.length;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    this.rawJsonExhausted = true;
    const error = extractStreamError(parsed, '', text);
    if (error) this.error = error;
  }
}

/**
 * True while nothing visible has reached the client and a later `response.failed` can still
 * fail over: the buffered bytes hold complete Responses lifecycle frames (`response.created`
 * etc.) and no other complete event, or no complete event yet and a first frame that may
 * still be a lifecycle or failure frame. The SSE parser ignores comments (`: ping`) and
 * unfinished frames. Any other first event (Chat/Anthropic SSE, NDJSON, plain JSON) is never
 * held.
 */
export function isLifecyclePreludeOnly(chunks: Uint8Array[]): boolean {
  const scanner = new StartupStreamScanner(Number.POSITIVE_INFINITY);
  for (const chunk of chunks) scanner.push(chunk);
  scanner.finish();
  return scanner.preludeOnly;
}

/**
 * Inspects the initial raw stream bytes for early SSE/JSON error events
 * (such as OpenRouter/OpenAI 429 rate limit or server errors sent with HTTP 200).
 * Supports single chunks or arrays of chunks that may contain multi-read SSE frames.
 */
export function parseInitialStreamError(input: Uint8Array | Uint8Array[]): Error | null {
  const bytes = Array.isArray(input) ? concatChunks(input) : input;
  if (!bytes || bytes.length === 0) return null;
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return null;

  // 1. Try parsing SSE frames (each keeps its own event type) or raw JSON
  const sseText = decodeSse(bytes).trim();
  const candidates: StreamErrorCandidate[] = [];
  for (const frame of sseText.split('\n\n')) {
    let frameEventType = '';
    const frameData: string[] = [];
    for (const rawLine of frame.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('event:')) {
        frameEventType = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        frameData.push(line.slice(5).trim());
      }
    }
    for (const json of frameData) {
      candidates.push({ json, eventType: frameEventType });
    }
    if (frameData.length > 1) {
      candidates.push({ json: frameData.join('\n'), eventType: frameEventType });
    }
  }
  if (text.startsWith('{') || text.startsWith('[')) {
    candidates.push({ json: text, eventType: '' });
  }

  return parseStreamErrorCandidates(candidates, text);
}

function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number
): Promise<TimedRead> {
  const pending = reader.read();
  const { promise, resolve, reject } = Promise.withResolvers<TimedRead>();
  let settled = false;
  const timer = setTimeout(
    () => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, pending });
    },
    Math.max(0, timeoutMs)
  );
  pending.then(
    (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false, result });
    },
    (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    }
  );
  return promise;
}

/**
 * Builds a response that replays buffered chunks and then continues from the upstream
 * reader. A read that was already in flight when the probe returned is awaited as the next
 * chunk, so bytes are neither dropped nor read twice.
 */
function createReplayResponse(
  response: Response,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffered: Uint8Array[],
  pending: Promise<ReadResult> | null
): Response {
  let pendingRead = pending;
  let index = 0;
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      while (index < buffered.length) {
        controller.enqueue(buffered[index++]!);
      }
    },
    async pull(controller) {
      try {
        const next = pendingRead ? await pendingRead : await reader.read();
        pendingRead = null;
        if (next.done) {
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(replay, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function recordProbeMetrics(startedAt: number, bytes: number, parseMs: number): void {
  recordStage('probe_wait', performance.now() - startedAt, bytes);
  recordStage('probe_parse', parseMs);
}

export async function probeStreamingStart(
  response: Response,
  stallConfig?: StallConfig | null
): Promise<StreamProbeResult> {
  const startedAt = performance.now();
  if (!response.body) {
    recordProbeMetrics(startedAt, 0, 0);
    return { ok: true, response };
  }

  // When TTFB stall detection is configured, probe the stream until we've
  // received ttfbBytes or the TTFB timeout fires. This allows the
  // failover loop to retry with a different provider when a provider is
  // slow to start responding.
  if (stallConfig?.ttfbMs != null) {
    logger.debug(
      `probeStreamingStart: using stall-aware probe (ttfbMs=${stallConfig.ttfbMs}, ttfbBytes=${stallConfig.ttfbBytes})`
    );
    return probeStreamingStartWithStallCheck(response, response.body, stallConfig, startedAt);
  }

  return probeStreamingStartDefault(response, response.body, startedAt);
}

async function probeStreamingStartDefault(
  response: Response,
  body: ReadableStream<Uint8Array>,
  startedAt: number
): Promise<StreamProbeResult> {
  const reader = body.getReader();
  const scanner = new StartupStreamScanner(PRELUDE_MAX_BYTES);
  const buffered: Uint8Array[] = [];
  let totalBytes = 0;
  const deadlineAt = startedAt + PRELUDE_MAX_WAIT_MS;

  try {
    const first = await readWithTimeout(reader, FIRST_BYTE_WAIT_MS);
    if (first.timedOut) {
      recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
      return {
        ok: true,
        response: createReplayResponse(response, reader, buffered, first.pending),
      };
    }

    let readResult = first.result;
    while (true) {
      if (readResult.done) {
        scanner.finish();
        break;
      }

      const chunk = readResult.value;
      buffered.push(chunk);
      totalBytes += chunk.length;
      scanner.push(chunk);

      if (scanner.getError()) break;
      // Hold back lifecycle-only prelude frames (response.created etc.): nothing visible
      // has been committed to the client, so a later response.failed can still fail over.
      if (!scanner.preludeOnly || scanner.getOversized() || totalBytes >= PRELUDE_MAX_BYTES) {
        break;
      }

      const remaining = deadlineAt - performance.now();
      if (remaining <= 0) break;
      const next = await readWithTimeout(reader, remaining);
      if (next.timedOut) {
        recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
        return {
          ok: true,
          response: createReplayResponse(response, reader, buffered, next.pending),
        };
      }
      readResult = next.result;
    }

    if (scanner.getError()) {
      reader.cancel().catch(() => {});
      const error = scanner.getError()!;
      logger.warn(`probeStreamingStart: detected early stream error: ${error.message}`);
      recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
      return { ok: false, error, streamStarted: false };
    }

    recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
    return {
      ok: true,
      response: createReplayResponse(response, reader, buffered, null),
    };
  } catch (error: unknown) {
    recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
      streamStarted: false,
    };
  }
}

/**
 * Stall-aware stream probe: reads from the stream until we've received
 * `stallConfig.ttfbBytes` bytes or the TTFB timeout fires.
 *
 * - If TTFB threshold is met → returns ok:true, stream continues normally.
 * - If TTFB timeout fires → returns ok:false with a stall error, which the
 *   failover loop treats as retryable (same as a network error before first byte).
 * - A lifecycle-only prelude keeps the probe retryable past the byte threshold, bounded by
 *   the TTFB timeout and `PRELUDE_MAX_BYTES`.
 */
async function probeStreamingStartWithStallCheck(
  response: Response,
  body: ReadableStream<Uint8Array>,
  stallConfig: StallConfig,
  startedAt: number
): Promise<StreamProbeResult> {
  const reader = body.getReader();
  const ttfbBytes = stallConfig.ttfbBytes;
  const ttfbMs = stallConfig.ttfbMs!;
  const scanner = new StartupStreamScanner(PRELUDE_MAX_BYTES);

  // Collected chunks to replay into the response stream
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamStarted = false;

  // TTFB stall timer
  let ttfbTimerId: ReturnType<typeof setTimeout> | undefined;
  const { promise: ttfbTimeoutPromise, resolve: resolveTtfbTimeout } =
    Promise.withResolvers<'ttfb_timeout'>();
  ttfbTimerId = setTimeout(() => resolveTtfbTimeout('ttfb_timeout'), ttfbMs);

  try {
    // Read chunks until we hit the TTFB byte threshold or the timeout. Keep reading past
    // lifecycle-only prelude frames (bounded by the same TTFB timer and the prelude byte cap)
    // so a later response.failed can still fail over, mirroring the default probe.
    while (totalBytes < ttfbBytes || scanner.preludeOnly) {
      if (scanner.getError()) break;
      if (scanner.getOversized() || totalBytes >= PRELUDE_MAX_BYTES) break;

      const pending = reader.read();
      const result = await Promise.race([pending, ttfbTimeoutPromise]);

      if (result === 'ttfb_timeout') {
        // TTFB stall detected — abort the reader
        pending.catch(() => {});
        reader
          .cancel(new DOMException('Stream stalled: TTFB timeout', 'TimeoutError'))
          .catch(() => {});
        logger.info(
          `TTFB stall probe: received ${totalBytes} bytes within ${ttfbMs}ms ` +
            `(threshold: ${ttfbBytes} bytes)`
        );
        recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
        return {
          ok: false,
          error: new Error(
            `Stream stalled: TTFB timeout — received ${totalBytes} bytes in ${ttfbMs}ms ` +
              `(threshold: ${ttfbBytes} bytes within ${ttfbMs}ms)`
          ),
          streamStarted,
        };
      }

      if (result.done) {
        // Stream ended before we got enough bytes — not a stall, just a short response
        scanner.finish();
        break;
      }

      chunks.push(result.value);
      totalBytes += result.value.length;
      scanner.push(result.value);
      // A lifecycle-only prelude has committed nothing visible, so it must stay retryable.
      const holding =
        scanner.preludeOnly && !scanner.getOversized() && totalBytes < PRELUDE_MAX_BYTES;
      streamStarted = !holding;
    }

    if (scanner.getError()) {
      reader.cancel().catch(() => {});
      const error = scanner.getError()!;
      logger.warn(`probeStreamingStart: detected early stream error: ${error.message}`);
      recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
      return { ok: false, error, streamStarted: false };
    }

    recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
    return {
      ok: true,
      response: createReplayResponse(response, reader, chunks, null),
    };
  } catch (error: unknown) {
    recordProbeMetrics(startedAt, totalBytes, scanner.getParseMs());
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
      streamStarted,
    };
  } finally {
    clearTimeout(ttfbTimerId);
  }
}
