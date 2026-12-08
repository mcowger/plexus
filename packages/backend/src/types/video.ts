import type { Pricing } from '../config';
import type { PlexusMetadata } from './unified';
import type { UsageRecord } from './usage';

/**
 * Async video generation contracts.
 *
 * Ingress: a client request on `/v1/videos` is parsed under exactly one
 * dialect into a `UnifiedVideoRequest`. Egress: the model's declared video API
 * type (`openrouter-videos` | `wokey-videos` | `openai-videos`) selects a
 * `VideoGenerationTransformer` that builds every upstream call for the job's
 * lifetime (create, status, content, cancel, delete).
 */

/** Client-facing request/response shape. `openai` also accepts Wokey's field names. */
export type VideoDialect = 'openrouter' | 'openai';

/** Base incoming API type; the dialect is its subtype (`videos:openrouter`). */
export const VIDEO_INCOMING_API_TYPE = 'videos';

export function videoIncomingApiType(dialect: VideoDialect): string {
  return `${VIDEO_INCOMING_API_TYPE}:${dialect}`;
}

export type VideoJobStatus =
  'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired';

const TERMINAL_VIDEO_STATUS: Record<VideoJobStatus, boolean> = {
  queued: false,
  in_progress: false,
  completed: true,
  failed: true,
  cancelled: true,
  expired: true,
};

export const TERMINAL_VIDEO_STATUSES: readonly VideoJobStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'expired',
];

export function isTerminalVideoStatus(status: VideoJobStatus): boolean {
  return TERMINAL_VIDEO_STATUS[status];
}

export type VideoInputRole = 'first_frame' | 'last_frame' | 'reference';
export type VideoInputKind = 'image' | 'video' | 'audio';

/** A media input either points at a URL (http(s) or data URL) or carries uploaded bytes. */
export type VideoInputSource =
  | { type: 'url'; url: string }
  | { type: 'bytes'; data: Buffer; mimeType: string; filename?: string };

export interface UnifiedVideoInput {
  role: VideoInputRole;
  kind: VideoInputKind;
  source: VideoInputSource;
}

/** Wokey generation modes; set only when the client sent `mode` explicitly. */
export type VideoGenerationMode =
  'text_to_video' | 'image_to_video' | 'first_last_frames' | 'multimodal_reference';

export interface VideoProviderPreferences {
  only?: string[];
  ignore?: string[];
  order?: string[];
  /** Provider-specific passthrough options keyed by provider slug (OpenRouter `provider.options`). */
  options?: Record<string, unknown>;
}

export interface UnifiedVideoRequest {
  requestId?: string;
  model: string;
  prompt?: string;
  /** Output duration in whole seconds. */
  duration?: number;
  /** Resolution tier, e.g. `720p`, `1080p`, `4k`/`4K`. */
  resolution?: string;
  /** Ratio such as `16:9`. */
  aspect_ratio?: string;
  /** Exact pixel size `WIDTHxHEIGHT`. */
  size?: string;
  mode?: VideoGenerationMode;
  inputs?: UnifiedVideoInput[];
  generate_audio?: boolean;
  seed?: number;
  provider?: VideoProviderPreferences;
  user?: string;
  dialect: VideoDialect;
  /** `videoIncomingApiType(dialect)`. */
  incomingApiType: string;
  originalBody?: unknown;
  metadata?: Record<string, unknown> & { plexus_metadata?: PlexusMetadata };
}

export interface UnifiedVideoError {
  code?: string;
  message: string;
}

/** Normalized result of a create or status call. */
export interface UnifiedVideoJobUpdate {
  status: VideoJobStatus;
  /** 0-100 when the upstream reports it. */
  progress?: number;
  /** Number of downloadable outputs once completed. */
  outputCount?: number;
  error?: UnifiedVideoError;
  /** Upstream-reported cost in USD (OpenRouter `usage.cost`, Wokey `price_usd`). */
  cost?: number;
  durationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  size?: string;
  hasAudio?: boolean;
  /** Content expiry, epoch milliseconds. */
  expiresAt?: number;
  /** Upstream-suggested next poll time, epoch milliseconds (Wokey `next_poll_at`). */
  nextPollAt?: number;
}

/**
 * One upstream HTTP call. `url` is either a path starting with `/` (appended
 * to the provider's base URL for the target API type) or an absolute URL the
 * upstream returned (e.g. OpenRouter's regional `polling_url`). Absolute URLs
 * are only fetched with credentials when `isTrustedVideoUpstreamUrl` accepts
 * them against the provider base URL.
 */
export interface VideoUpstreamRequest {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  body?: Record<string, unknown> | FormData;
  headers?: Record<string, string>;
}

export interface VideoCreateResult {
  upstreamJobId: string;
  upstreamPollUrl?: string;
  update: UnifiedVideoJobUpdate;
}

/** What a transformer needs to address an existing upstream job. */
export interface VideoJobUpstreamRef {
  upstreamJobId: string;
  upstreamPollUrl?: string | null;
  outputCount?: number | null;
}

export interface VideoCreateContext {
  signal?: AbortSignal;
  /** Plexus job id; Wokey sends it as `Idempotency-Key`. */
  idempotencyKey: string;
}

export interface VideoGenerationTransformer {
  /** Target API type served, e.g. `wokey-videos`. */
  readonly name: string;

  /** Throws `VideoRequestValidationError` (400) for fields the target cannot represent. */
  buildCreateRequest(
    request: UnifiedVideoRequest,
    ctx: VideoCreateContext
  ): Promise<VideoUpstreamRequest>;
  parseCreateResponse(json: unknown): VideoCreateResult;

  buildStatusRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest;
  parseStatusResponse(json: unknown): UnifiedVideoJobUpdate;

  buildContentRequest(job: VideoJobUpstreamRef, index: number): VideoUpstreamRequest;

  /** Cancel a job that has not reached a terminal state. Absent = upstream cannot cancel. */
  buildCancelRequest?(job: VideoJobUpstreamRef): VideoUpstreamRequest;
  /** Delete stored content of a completed job. Absent = upstream cannot delete. */
  buildDeleteRequest?(job: VideoJobUpstreamRef): VideoUpstreamRequest;
}

export class VideoRequestValidationError extends Error {
  routingContext: { statusCode: number; code: string };

  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.name = 'VideoRequestValidationError';
    this.routingContext = {
      statusCode,
      code:
        code ??
        (statusCode === 400
          ? 'invalid_request_error'
          : statusCode === 404
            ? 'not_found_error'
            : statusCode === 409
              ? 'conflict_error'
              : statusCode === 501
                ? 'unsupported_video_feature'
                : 'upstream_invalid_response'),
    };
  }
}

/** Durable job row (`video_jobs`). Timestamps are epoch milliseconds. */
export interface VideoJobRecord {
  /** Plexus job id, `video_<uuid>`. */
  id: string;
  /** Links the job to its `request_usage` row. */
  requestId: string;
  apiKey: string | null;
  attribution: string | null;
  dialect: VideoDialect;
  incomingAlias: string;
  provider: string;
  targetModel: string;
  targetApiType: string;
  canonicalModel: string | null;
  upstreamJobId: string;
  upstreamPollUrl: string | null;
  status: VideoJobStatus;
  progress: number | null;
  outputCount: number | null;
  error: UnifiedVideoError | null;
  prompt: string | null;
  durationSeconds: number | null;
  resolution: string | null;
  aspectRatio: string | null;
  size: string | null;
  hasAudio: boolean | null;
  /** Pricing and discount captured at submit time, used when the job is finalized. */
  pricing: Pricing | null;
  providerDiscount: number | null;
  /** Usage row as saved at submit; finalization merges terminal fields into it and upserts. */
  usageSnapshot: Partial<UsageRecord> | null;
  cost: number | null;
  costSource: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  expiresAt: number | null;
  nextPollAt: number | null;
  pollFailures: number;
  contentDeletedAt: number | null;
}

/** Route/target data returned by `Dispatcher.dispatchVideoCreate`. */
export interface VideoDispatchResult {
  create: VideoCreateResult;
  provider: string;
  targetModel: string;
  targetApiType: string;
  canonicalModel?: string;
  pricing?: Pricing;
  providerDiscount?: number;
  attemptCount: number;
  retryHistory?: string;
}

/** Inputs for `per_second` pricing in `calculateCosts`. */
export interface VideoCostUnits {
  seconds: number;
  resolution?: string;
  hasAudio?: boolean;
}

/**
 * Absolute upstream URLs (e.g. OpenRouter's regional `polling_url`) only get
 * credentials when they stay on the provider's https origin family: same host
 * as the configured base URL, or a subdomain of its parent domain
 * (`eu.openrouter.ai` for base `openrouter.ai`).
 */
export function isTrustedVideoUpstreamUrl(candidate: string, baseUrl: string): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(candidate);
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (target.protocol !== base.protocol) return false;
  if (target.port !== base.port) return false;
  if (target.hostname === base.hostname) return true;
  const labels = base.hostname.split('.');
  const parent = labels.length > 2 ? labels.slice(1).join('.') : base.hostname;
  return target.hostname.endsWith(`.${parent}`);
}
