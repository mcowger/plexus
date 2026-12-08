import type { VideoJobRecord } from '../../../types/video';

type JsonObject = Record<string, unknown>;

function hasDownloads(job: VideoJobRecord): boolean {
  return job.status === 'completed' && (job.outputCount ?? 0) > 0;
}

function contentUrl(publicBaseUrl: string, id: string, index: number): string {
  return `${publicBaseUrl}/v1/videos/${id}/content?index=${index}`;
}

function toUnixSeconds(epochMs: number): number {
  return Math.floor(epochMs / 1000);
}

/** `expired` is not a client-visible status; it reads as a failure with code `expired`. */
function jobError(job: VideoJobRecord): { code: string | null; message: string } | null {
  if (job.status === 'expired') {
    return {
      code: 'expired',
      message: job.error?.message ?? 'Video job expired before completion',
    };
  }
  return job.error ? { code: job.error.code ?? null, message: job.error.message } : null;
}

/** Status names that differ from the stored job status in the OpenRouter dialect. */
const OPENROUTER_STATUS_OVERRIDES: Record<string, string> = {
  queued: 'pending',
  expired: 'failed',
};

function formatOpenRouterJob(job: VideoJobRecord, publicBaseUrl: string): JsonObject {
  const status = OPENROUTER_STATUS_OVERRIDES[job.status] ?? job.status;
  const out: JsonObject = {
    id: job.id,
    polling_url: `${publicBaseUrl}/v1/videos/${job.id}`,
    status,
  };
  if (hasDownloads(job)) {
    out.unsigned_urls = Array.from({ length: job.outputCount ?? 0 }, (_, index) =>
      contentUrl(publicBaseUrl, job.id, index)
    );
  }
  if (job.cost !== null) out.usage = { cost: job.cost };
  const error = jobError(job);
  if (error) out.error = error;
  if (job.expiresAt !== null) out.expires_at = toUnixSeconds(job.expiresAt);
  return out;
}

/** OpenAI Video object with Wokey extras; used for every job in lists regardless of dialect. */
function formatOpenAiVideo(job: VideoJobRecord, publicBaseUrl: string): JsonObject {
  const out: JsonObject = {
    id: job.id,
    object: 'video',
    model: job.incomingAlias,
    status: job.status === 'expired' ? 'failed' : job.status,
    progress: job.status === 'completed' ? 100 : (job.progress ?? 0),
    created_at: toUnixSeconds(job.createdAt),
    completed_at: job.completedAt === null ? null : toUnixSeconds(job.completedAt),
    expires_at: job.expiresAt === null ? null : toUnixSeconds(job.expiresAt),
    seconds: job.durationSeconds === null ? null : String(job.durationSeconds),
    size: job.size,
    prompt: job.prompt,
    error: jobError(job),
  };
  if (job.cost !== null) out.price_usd = job.cost;
  if (job.durationSeconds !== null) out.duration_seconds = job.durationSeconds;
  if (job.aspectRatio !== null) out.ratio = job.aspectRatio;
  if (job.resolution !== null) out.video_resolution = job.resolution;
  if (hasDownloads(job)) out.content_url = contentUrl(publicBaseUrl, job.id, 0);
  return out;
}

/** Create (202) and GET response, shaped by the job's stored dialect. */
export function formatVideoJob(
  job: VideoJobRecord,
  publicBaseUrl: string
): Record<string, unknown> {
  return job.dialect === 'openrouter'
    ? formatOpenRouterJob(job, publicBaseUrl)
    : formatOpenAiVideo(job, publicBaseUrl);
}

export function formatVideoJobList(
  jobs: VideoJobRecord[],
  publicBaseUrl: string,
  hasMore: boolean
): Record<string, unknown> {
  // Always OpenAI-shaped: VideoList items are documented as the OpenAI job shape.
  const data = jobs.map((job) => formatOpenAiVideo(job, publicBaseUrl));
  return {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: hasMore,
  };
}

export function formatVideoDeleted(job: VideoJobRecord): Record<string, unknown> {
  return { id: job.id, object: 'video.deleted', deleted: true };
}
