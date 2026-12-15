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
    const timeoutId = setTimeout(() => timeout.resolve('timeout'), MAX_PROVIDER_ERROR_BODY_READ_MS);
    timeoutId.unref?.();

    try {
      for (;;) {
        const result = await Promise.race([reader.read(), timeout.promise]);
        if (result === 'timeout') {
          truncation = 'timeout';
          break;
        }
        if (result.done) {
          finished = true;
          break;
        }

        const value = result.value;
        if (!value || value.length === 0) continue;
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
