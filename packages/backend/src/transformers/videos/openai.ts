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
  rejectUnsupported,
  toUnifiedError,
  upstreamErrorSchema,
} from './media';

const TARGET = 'OpenAI video';

const jobSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  progress: z.number().nullish(),
  seconds: z.string().nullish(),
  size: z.string().nullish(),
  completed_at: z.number().nullish(),
  expires_at: z.number().nullish(),
  error: upstreamErrorSchema,
});

type JobResponse = z.infer<typeof jobSchema>;

/** Upstream `seconds` is a string; keep only a finite value so NaN never reaches pricing. */
function parseSeconds(seconds: string | null | undefined): number | undefined {
  if (!seconds) return undefined;
  const value = Number(seconds);
  return Number.isFinite(value) ? value : undefined;
}

function toJobUpdate(job: JobResponse): UnifiedVideoJobUpdate {
  const status = identityJobStatus(job.status, TARGET);
  return {
    status,
    progress: job.progress ?? undefined,
    outputCount: status === 'completed' ? 1 : undefined,
    error: toUnifiedError(job.error),
    durationSeconds: parseSeconds(job.seconds),
    size: job.size ?? undefined,
    expiresAt: job.expires_at ? job.expires_at * 1000 : undefined,
  };
}

const RESOLUTION_SHORT_SIDE: Record<string, number> = {
  '480p': 480,
  '720p': 720,
  '1080p': 1080,
  '1440p': 1440,
  '2k': 1440,
  '2160p': 2160,
  '4k': 2160,
};

/** OpenAI takes `size` (`WxH`); derive it from a resolution tier and aspect ratio. */
function sizeFromResolution(resolution?: string, aspectRatio?: string): string | undefined {
  if (resolution === undefined && aspectRatio === undefined) return undefined;
  const shortSide = RESOLUTION_SHORT_SIDE[(resolution ?? '720p').toLowerCase()];
  if (shortSide === undefined) {
    throw new VideoRequestValidationError(
      `OpenAI video targets cannot map resolution '${resolution}' to a size`
    );
  }
  const ratio = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspectRatio ?? '16:9');
  const ratioWidth = ratio ? Number(ratio[1]) : 0;
  const ratioHeight = ratio ? Number(ratio[2]) : 0;
  if (ratioWidth <= 0 || ratioHeight <= 0) {
    throw new VideoRequestValidationError(`Invalid aspect_ratio '${aspectRatio}'`);
  }
  // Dimensions must be even for video encoders.
  return ratioWidth >= ratioHeight
    ? `${Math.round((shortSide * ratioWidth) / ratioHeight / 2) * 2}x${shortSide}`
    : `${shortSide}x${Math.round((shortSide * ratioHeight) / ratioWidth / 2) * 2}`;
}

const RESOLUTION_TIERS: ReadonlyArray<readonly [number, string]> = [
  [480, '480p'],
  [720, '720p'],
  [1080, '1080p'],
  [1440, '1440p'],
  [2160, '2160p'],
];

/** Smallest standard tier whose short side covers the size's short side (1024x1792 -> 1080p). */
export function resolutionFromSize(size: string): string | undefined {
  const match = /^(\d+)x(\d+)$/i.exec(size);
  if (!match) return undefined;
  const shortSide = Math.min(Number(match[1]), Number(match[2]));
  return RESOLUTION_TIERS.find(([tier]) => tier >= shortSide)?.[1];
}

export class OpenAIVideoTransformer implements VideoGenerationTransformer {
  readonly name = 'openai-videos';

  async buildCreateRequest(request: UnifiedVideoRequest): Promise<VideoUpstreamRequest> {
    rejectUnsupported('OpenAI video targets', [
      ['mode', request.mode],
      ['generate_audio', request.generate_audio],
      ['seed', request.seed],
    ]);
    if (
      request.size !== undefined &&
      (request.resolution !== undefined || request.aspect_ratio !== undefined)
    ) {
      throw new VideoRequestValidationError(
        'Send either size or resolution/aspect_ratio to OpenAI video targets, not both'
      );
    }

    const body: Record<string, unknown> = { model: request.model };
    if (request.prompt !== undefined) body.prompt = request.prompt;
    if (request.duration !== undefined) body.seconds = String(request.duration);
    const size = request.size ?? sizeFromResolution(request.resolution, request.aspect_ratio);
    if (size !== undefined) body.size = size;
    if (request.user !== undefined) body.user = request.user;

    const inputs = request.inputs ?? [];
    if (inputs.length > 1) {
      throw new VideoRequestValidationError('OpenAI video targets accept a single input reference');
    }
    const [input] = inputs;
    if (input) {
      if (input.kind !== 'image' || input.role === 'last_frame') {
        throw new VideoRequestValidationError(
          'OpenAI video targets accept only one image as first_frame or reference input'
        );
      }
      body.input_reference = { image_url: inputToUrl(input) };
    }

    return { method: 'POST', url: '/videos', body };
  }

  parseCreateResponse(json: unknown): VideoCreateResult {
    const job = parseUpstream(jobSchema, json, TARGET);
    return { upstreamJobId: job.id, update: toJobUpdate(job) };
  }

  buildStatusRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest {
    return { method: 'GET', url: `/videos/${encodeURIComponent(job.upstreamJobId)}` };
  }

  parseStatusResponse(json: unknown): UnifiedVideoJobUpdate {
    return toJobUpdate(parseUpstream(jobSchema, json, TARGET));
  }

  buildContentRequest(job: VideoJobUpstreamRef, index: number): VideoUpstreamRequest {
    if (index !== 0) {
      throw new VideoRequestValidationError('OpenAI video jobs have a single output');
    }
    return {
      method: 'GET',
      url: `/videos/${encodeURIComponent(job.upstreamJobId)}/content?variant=video`,
    };
  }

  buildDeleteRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest {
    return { method: 'DELETE', url: `/videos/${encodeURIComponent(job.upstreamJobId)}` };
  }
}
