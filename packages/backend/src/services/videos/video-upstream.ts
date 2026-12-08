import { getConfig } from '../../config';
import {
  isTrustedVideoUpstreamUrl,
  type VideoJobUpstreamRef,
  VideoRequestValidationError,
  type VideoUpstreamRequest,
} from '../../types/video';
import { fetchWithSession } from '../../utils/fetch-sessions';
import { VideoGenerationTransformerFactory } from '../dispatch/video-transformer-factory';
import { resolveVideoProviderBaseUrl } from '../providers/provider-api-selection';
import type { RouteResult } from '../routing/router';

export interface VideoUpstreamTarget {
  baseUrl: string;
  headers: Record<string, string>;
}

/** Identifies the upstream target of a stored video job. */
export interface VideoJobTarget {
  provider: string;
  model: string;
  targetApiType: string;
}

/** Base URL and auth headers for a video target; `targetApiType` must be a video type. */
export function resolveVideoUpstreamTarget(
  route: RouteResult,
  targetApiType: string
): VideoUpstreamTarget {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (route.config.api_key) {
    headers.Authorization = `Bearer ${route.config.api_key}`;
  }
  if (route.config.headers) {
    Object.assign(headers, route.config.headers);
  }
  return {
    baseUrl: resolveVideoProviderBaseUrl(route, targetApiType),
    headers,
  };
}

/** Upstream calls that produce no response headers within this window are aborted. */
const HEADER_TIMEOUT_MS = 30_000;

/**
 * Sends one fetch, aborting it when the caller aborts or no headers arrive within
 * `HEADER_TIMEOUT_MS`. The timer is cleared as soon as headers arrive, so a slow streaming
 * body is only cut off by the caller's signal (for example a client disconnect).
 */
async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  callerSignal?: AbortSignal
): Promise<Response> {
  const headerTimeout = new AbortController();
  const timer = setTimeout(
    () =>
      headerTimeout.abort(
        new DOMException(`No response headers within ${HEADER_TIMEOUT_MS}ms`, 'TimeoutError')
      ),
    HEADER_TIMEOUT_MS
  );
  const signal = callerSignal
    ? AbortSignal.any([headerTimeout.signal, callerSignal])
    : headerTimeout.signal;
  try {
    return await fetchWithSession(url, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves a transformer URL: paths are joined to the base URL; absolute URLs
 * (e.g. OpenRouter's regional `polling_url`) must stay on the provider's origin
 * family, or the API key would leak to another host.
 */
export function resolveVideoUpstreamUrl(baseUrl: string, url: string): string {
  if (url.startsWith('/')) return `${baseUrl}${url}`;
  if (!isTrustedVideoUpstreamUrl(url, baseUrl)) {
    throw new VideoRequestValidationError(
      `Refusing to send credentials to untrusted video upstream URL '${url}'`,
      502
    );
  }
  return url;
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Sends one transformer-built request. Redirects are followed by hand: a hop keeps the
 * provider credentials only while it stays on the trusted upstream origin, and only GET
 * requests are followed at all. Other hops receive just `extraHeaders`.
 */
export async function sendVideoUpstreamRequest(
  upstreamTarget: VideoUpstreamTarget,
  upstream: VideoUpstreamRequest,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const headers: Record<string, string> = {
    ...upstreamTarget.headers,
    ...upstream.headers,
    ...extraHeaders,
  };
  let body: FormData | string | undefined;
  if (upstream.body instanceof FormData) {
    body = upstream.body;
  } else if (upstream.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(upstream.body);
  }

  let url = resolveVideoUpstreamUrl(upstreamTarget.baseUrl, upstream.url);
  let credentialed = true;
  for (let hop = 0; ; hop++) {
    const response = await fetchWithHeaderTimeout(
      url,
      {
        method: upstream.method,
        headers: credentialed ? headers : (extraHeaders ?? {}),
        body,
        redirect: 'manual',
      },
      signal
    );
    const location = response.headers.get('location');
    if (
      !REDIRECT_STATUSES.has(response.status) ||
      !location ||
      upstream.method !== 'GET' ||
      hop === MAX_REDIRECTS
    ) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    url = new URL(location, url).toString();
    credentialed = isTrustedVideoUpstreamUrl(url, upstreamTarget.baseUrl);
  }
}

/**
 * Sends a cancel request for a video job Plexus tracks or has just created. Throws when the
 * transformer cannot cancel (409) or upstream rejects the cancel (502); the response body is
 * discarded either way.
 */
export async function cancelVideoUpstreamJob(
  target: VideoJobTarget,
  ref: VideoJobUpstreamRef
): Promise<void> {
  const transformer = VideoGenerationTransformerFactory.getTransformer(target.targetApiType);
  if (!transformer.buildCancelRequest) {
    throw new VideoRequestValidationError(
      `Video job ${ref.upstreamJobId} cannot be cancelled on ${target.targetApiType}`,
      409
    );
  }
  const response = await fetchVideoUpstream(target, transformer.buildCancelRequest(ref));
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new VideoRequestValidationError(
      `Upstream cancel for ${ref.upstreamJobId} failed with status ${response.status}`,
      502,
      'upstream_invalid_response'
    );
  }
}

/**
 * Sends a status, content, cancel or delete request for an existing video job.
 * Resolves the provider from config, so it works without a routing decision.
 * Returns the raw response; callers decide how to treat non-2xx statuses.
 */
export function fetchVideoUpstream(
  target: VideoJobTarget,
  upstream: VideoUpstreamRequest,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<Response> {
  const config = getConfig().providers[target.provider];
  if (!config) {
    throw new VideoRequestValidationError(
      `Provider '${target.provider}' for video job is no longer configured`,
      502
    );
  }
  const route: RouteResult = {
    provider: target.provider,
    model: target.model,
    config,
  };
  const upstreamTarget = resolveVideoUpstreamTarget(route, target.targetApiType);
  return sendVideoUpstreamRequest(upstreamTarget, upstream, options.signal, options.headers);
}
