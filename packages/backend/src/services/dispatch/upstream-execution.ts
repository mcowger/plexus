import { getConfig } from '../../config';
import { fetchWithSession } from '../../utils/fetch-sessions';
import type { StallConfig } from '../inspectors/stall-inspector';
import { measureSync } from '../observability/runtime-metrics';
import { probeStreamingStart as probeStreamStart } from '../probes/stream-probe';

export type AttemptTimeout = {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
};

export type ResolveTimeoutMs = (timeoutMs?: number | null) => number;

/** Creates the per-provider timeout used by an upstream attempt. */
export function createAttemptTimeout(
  signal: AbortSignal | undefined,
  providerTimeoutMs: number | null | undefined,
  resolveTimeoutMs?: ResolveTimeoutMs
): AttemptTimeout {
  const timeoutMs = resolveTimeoutMs
    ? resolveTimeoutMs(providerTimeoutMs ?? null)
    : (providerTimeoutMs ?? (getConfig().timeout?.defaultSeconds ?? 300) * 1000);
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => {
    timeoutController.abort(new DOMException('Upstream request timed out', 'TimeoutError'));
  }, timeoutMs);
  timeoutId.unref?.();

  return {
    signal: signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal,
    isTimedOut: () => timeoutController.signal.aborted,
    cleanup: () => clearTimeout(timeoutId),
  };
}

// lib.dom omits Bun's zstd decoder overload.
const BunDecompressionStream = DecompressionStream as new (
  format: Bun.CompressionFormat
) => DecompressionStream;

/** Performs the HTTP request to an upstream provider. */
export async function executeUpstreamRequest(
  url: string,
  headers: Record<string, string>,
  payload: any,
  signal?: AbortSignal
): Promise<Response> {
  const body: string | undefined = measureSync('request_serialize', () => JSON.stringify(payload));
  // Bun 1.5's automatic decoder accepts a truncated body as a clean EOF.
  // Keep the same compression negotiation but surface decode errors to the stream consumer.
  const init: BunFetchRequestInit = {
    method: 'POST',
    headers: { 'accept-encoding': 'gzip, deflate, br, zstd', ...headers },
    body,
    signal,
    decompress: false,
  };
  const response = await fetchWithSession(url, init);
  const encoding = response.headers.get('content-encoding');
  if (!encoding || !response.body) return response;

  let decoded = response.body;
  for (const coding of encoding.toLowerCase().split(',').reverse()) {
    const format = coding.trim();
    if (format === 'identity') continue;
    if (format !== 'gzip' && format !== 'deflate' && format !== 'br' && format !== 'zstd') {
      await decoded.cancel();
      throw new Error(`Unsupported upstream content encoding: ${format}`);
    }
    decoded = decoded.pipeThrough(new BunDecompressionStream(format === 'br' ? 'brotli' : format));
  }
  const result = new Response(decoded, response);
  result.headers.delete('content-encoding');
  result.headers.delete('content-length');
  return result;
}

/** Probes a streaming response before it is committed to the client. */
export function probeStreamingStart(
  response: Response,
  stallConfig?: StallConfig | null
): Promise<{ ok: true; response: Response } | { ok: false; error: Error; streamStarted: boolean }> {
  return probeStreamStart(response, stallConfig);
}
