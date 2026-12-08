import { getConfig } from '../../config';
import {
  isTrustedVideoUpstreamUrl,
  VideoRequestValidationError,
  type VideoUpstreamRequest,
} from '../../types/video';
import { fetchWithSession } from '../../utils/fetch-sessions';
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
    const response = await fetchWithSession(url, {
      method: upstream.method,
      headers: credentialed ? headers : (extraHeaders ?? {}),
      body,
      signal,
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (
      !REDIRECT_STATUSES.has(response.status) ||
      !location ||
      upstream.method !== 'GET' ||
      hop === MAX_REDIRECTS
    ) {
      return response;
    }
    url = new URL(location, url).toString();
    credentialed = isTrustedVideoUpstreamUrl(url, upstreamTarget.baseUrl);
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
