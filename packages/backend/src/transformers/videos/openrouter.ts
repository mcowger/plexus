import { z } from 'zod';

import {
  type UnifiedVideoJobUpdate,
  type UnifiedVideoRequest,
  type VideoCreateResult,
  type VideoGenerationTransformer,
  type VideoJobUpstreamRef,
  VideoRequestValidationError,
  type VideoUpstreamRequest,
} from '../../types/video';
import {
  identityJobStatus,
  inputToUrl,
  parseUpstream,
  toUnifiedError,
  upstreamErrorSchema,
} from './media';

const TARGET = 'OpenRouter video';

const jobSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'cancelled', 'expired']),
  polling_url: z.string().min(1).nullish(),
  unsigned_urls: z.array(z.string()).nullish(),
  expires_at: z.number().nullish(),
  error: upstreamErrorSchema,
  usage: z.object({ cost: z.number().nullish() }).nullish(),
});

type JobResponse = z.infer<typeof jobSchema>;

function toJobUpdate(job: JobResponse): UnifiedVideoJobUpdate {
  // OpenRouter's `pending` (admitted, queued) is Plexus's `queued`.
  const status = identityJobStatus(job.status === 'pending' ? 'queued' : job.status, TARGET);
  return {
    status,
    outputCount: job.unsigned_urls?.length,
    error: toUnifiedError(job.error),
    cost: job.usage?.cost ?? undefined,
    expiresAt: job.expires_at ? job.expires_at * 1000 : undefined,
  };
}

export class OpenRouterVideoTransformer implements VideoGenerationTransformer {
  readonly name = 'openrouter-videos';

  async buildCreateRequest(request: UnifiedVideoRequest): Promise<VideoUpstreamRequest> {
    if (request.mode !== undefined) {
      throw new VideoRequestValidationError('mode is not supported by OpenRouter video targets');
    }

    const body: Record<string, unknown> = { model: request.model };
    if (request.prompt !== undefined) body.prompt = request.prompt;
    if (request.duration !== undefined) body.duration = request.duration;
    if (request.resolution !== undefined) body.resolution = request.resolution;
    if (request.aspect_ratio !== undefined) body.aspect_ratio = request.aspect_ratio;
    if (request.size !== undefined) body.size = request.size;
    if (request.generate_audio !== undefined) body.generate_audio = request.generate_audio;
    if (request.seed !== undefined) body.seed = request.seed;
    if (request.user !== undefined) body.user = request.user;

    const frameImages: Array<Record<string, unknown>> = [];
    const references: Array<Record<string, unknown>> = [];
    for (const input of request.inputs ?? []) {
      if (input.source.type === 'bytes' && input.kind !== 'image') {
        throw new VideoRequestValidationError(
          `Uploaded ${input.kind} files are not supported for OpenRouter video targets; pass a URL`
        );
      }
      const url = inputToUrl(input);
      if (input.role === 'reference') {
        const key = `${input.kind}_url`;
        references.push({ type: key, [key]: { url } });
        continue;
      }
      if (input.kind !== 'image') {
        throw new VideoRequestValidationError(
          `${input.role} must be an image for OpenRouter video targets`
        );
      }
      frameImages.push({ type: 'image_url', image_url: { url }, frame_type: input.role });
    }
    if (frameImages.length > 0) body.frame_images = frameImages;
    if (references.length > 0) body.input_references = references;

    return { method: 'POST', url: '/videos', body };
  }

  parseCreateResponse(json: unknown): VideoCreateResult {
    const job = parseUpstream(jobSchema, json, TARGET);
    return {
      upstreamJobId: job.id,
      upstreamPollUrl: job.polling_url ?? undefined,
      update: toJobUpdate(job),
    };
  }

  buildStatusRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest {
    return {
      method: 'GET',
      url: job.upstreamPollUrl || `/videos/${encodeURIComponent(job.upstreamJobId)}`,
    };
  }

  parseStatusResponse(json: unknown): UnifiedVideoJobUpdate {
    return toJobUpdate(parseUpstream(jobSchema, json, TARGET));
  }

  buildContentRequest(job: VideoJobUpstreamRef, index: number): VideoUpstreamRequest {
    return {
      method: 'GET',
      url: `/videos/${encodeURIComponent(job.upstreamJobId)}/content?index=${index}`,
    };
  }
}
