import { recordStage } from '../observability/runtime-metrics';

/**
 * Non-2xx bodies are diagnostics, not payloads. Reading them without a limit
 * lets a provider pin memory and then force synchronous JSON/regex work over
 * the whole body while unrelated streams wait on the event loop.
 */
export const MAX_PROVIDER_ERROR_BODY_BYTES = 64 * 1024;

/**
 * A body can also never finish without ever exceeding the byte cap (a provider
 * that opens an error response and stalls). Bound the wait as well.
 */
export const MAX_PROVIDER_ERROR_BODY_READ_MS = 5_000;

const BYTE_TRUNCATION_MARKER = `... [truncated after ${MAX_PROVIDER_ERROR_BODY_BYTES} bytes]`;
const TIMEOUT_TRUNCATION_MARKER = `... [truncated after ${MAX_PROVIDER_ERROR_BODY_READ_MS}ms read timeout]`;

/**
 * A stream that emits empty chunks can keep resolving `read()` forever in the
 * microtask queue without making byte progress, starving the deadline timer
 * (and the rest of the event loop). Yield a turn periodically so the timeout
 * can actually fire.
 */
const EMPTY_READ_YIELD_INTERVAL = 1024;

function yieldToEventLoop(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}

function decodeChunks(chunks: Uint8Array[], totalLength: number): string {
  if (chunks.length === 0) return '';
  if (chunks.length === 1) return new TextDecoder().decode(chunks[0]);

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

function appendTruncationMarker(text: string, marker: string): string {
  return text ? `${text}\n${marker}` : marker;
}

/**
 * Reads a provider error body with bounded memory and bounded wall time.
 *
 * Returns the body text plus a truncation marker when either limit was hit;
 * ordinary small error bodies are returned unchanged. `error_read` records
 * the elapsed time including body I/O, plus the number of bytes received.
 * Byte/read-time truncation intentionally does not throw: callers still need
 * the status code, headers and whatever text arrived to classify/fail over.
 */
export async function readProviderErrorBody(response: Response): Promise<string> {
  const startedAt = performance.now();
  let bytesRead = 0;

  try {
    if (!response.body) {
      return await response.text();
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let retainedBytes = 0;
    let truncation: 'bytes' | 'timeout' | null = null;
    let finished = false;

    const timeout = Promise.withResolvers<'timeout'>();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      timeout.resolve('timeout');
    }, MAX_PROVIDER_ERROR_BODY_READ_MS);
    timeoutId.unref?.();
    let emptyReads = 0;

    try {
      for (;;) {
        // A buffered stream can settle `reader.read()` before an already-resolved
        // timeout promise, so check the flag explicitly rather than relying on
        // race ordering to observe the deadline.
        if (timedOut) {
          truncation = 'timeout';
          break;
        }
        const result = await Promise.race([timeout.promise, reader.read()]);
        if (result === 'timeout') {
          truncation = 'timeout';
          break;
        }
        if (result.done) {
          finished = true;
          break;
        }

        const value = result.value;
        if (!value || value.length === 0) {
          if (++emptyReads % EMPTY_READ_YIELD_INTERVAL === 0) {
            await yieldToEventLoop();
          }
          continue;
        }
        bytesRead += value.length;

        const remaining = MAX_PROVIDER_ERROR_BODY_BYTES - retainedBytes;
        if (value.length > remaining) {
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          retainedBytes = MAX_PROVIDER_ERROR_BODY_BYTES;
          truncation = 'bytes';
          break;
        }

        chunks.push(value);
        retainedBytes += value.length;
      }
    } finally {
      clearTimeout(timeoutId);
      if (!finished) reader.cancel().catch(() => {});
    }

    const text = decodeChunks(chunks, retainedBytes);
    if (!truncation) return text;
    return appendTruncationMarker(
      text,
      truncation === 'bytes' ? BYTE_TRUNCATION_MARKER : TIMEOUT_TRUNCATION_MARKER
    );
  } finally {
    recordStage('error_read', performance.now() - startedAt, bytesRead);
  }
}
