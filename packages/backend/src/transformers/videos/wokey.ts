import { z } from 'zod';

import {
  type UnifiedVideoInput,
  type UnifiedVideoJobUpdate,
  type UnifiedVideoRequest,
  type VideoCreateContext,
  type VideoCreateResult,
  type VideoGenerationMode,
  type VideoGenerationTransformer,
  type VideoJobUpstreamRef,
  VideoRequestValidationError,
  type VideoUpstreamRequest,
} from '../../types/video';
import { logger } from '../../utils/logger';
import {
  identityJobStatus,
  loadVideoInput,
  parseUpstream,
  rejectUnsupported,
  toUnifiedError,
  upstreamErrorSchema,
} from './media';

const TARGET = 'Wokey video';

/** Wokey takes at most 50 media inputs totalling 100 MB per request. */
const MAX_WOKEY_INPUTS = 50;
const MAX_WOKEY_INPUT_TOTAL_BYTES = 100 * 1024 * 1024;

function inputBudgetExceeded(): VideoRequestValidationError {
  return new VideoRequestValidationError(
    `Wokey video inputs exceed the ${MAX_WOKEY_INPUT_TOTAL_BYTES} byte total limit`
  );
}

const jobSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  price_usd: z.union([z.number(), z.string()]).nullish(),
  error: upstreamErrorSchema,
  next_poll_at: z.union([z.number(), z.string()]).nullish(),
});

type JobResponse = z.infer<typeof jobSchema>;

function toJobUpdate(job: JobResponse): UnifiedVideoJobUpdate {
  const status = identityJobStatus(job.status, TARGET);
  return {
    status,
    outputCount: status === 'completed' ? 1 : undefined,
    error: toUnifiedError(job.error),
    cost: parseCost(job.price_usd),
    nextPollAt: parseNextPollAt(job.next_poll_at),
  };
}

function parseCost(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const cost = Number(value);
  if (Number.isFinite(cost)) return cost;
  // price_usd is informational; a malformed value must not discard a completed job.
  logger.warn(`${TARGET} returned an invalid price_usd, ignoring it: ${value}`);
  return undefined;
}

/** Epoch numbers below 1e12 are seconds; larger ones are milliseconds. */
const EPOCH_MS_THRESHOLD = 1e12;

function parseNextPollAt(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return value < EPOCH_MS_THRESHOLD ? value * 1000 : value;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    logger.warn(`${TARGET} returned an invalid next_poll_at, ignoring it: ${value}`);
    return undefined;
  }
  return parsed;
}

/** Wokey takes media inputs as multipart fields: frame images by mode, everything else by kind. */
function mediaFieldName(kind: string, role: string, mode: VideoGenerationMode | undefined): string {
  if (kind === 'image') {
    if (mode === 'first_last_frames') {
      if (role === 'first_frame' || role === 'last_frame') return role;
    } else if (role !== 'last_frame') {
      return 'image';
    }
    throw new VideoRequestValidationError(
      `image role "${role}" is not valid for Wokey mode ${mode}`
    );
  }
  if (role !== 'reference') {
    throw new VideoRequestValidationError(
      `${kind} inputs must use the reference role for Wokey video targets`
    );
  }
  return kind;
}

/**
 * Resolves each input's Wokey role and the generation mode. An explicit `mode` is kept; otherwise
 * the mode follows from the input roles. Wokey accepts one first frame, so extra `image` inputs
 * (and every image under an explicit multimodal_reference) are references.
 */
function resolveWokeyInputs(request: UnifiedVideoRequest): {
  mode: VideoGenerationMode | undefined;
  inputs: UnifiedVideoInput[];
} {
  const firstFrameCount = (request.inputs ?? []).filter(
    (input) => input.kind === 'image' && input.role === 'first_frame'
  ).length;
  const demote = request.mode === 'multimodal_reference' || firstFrameCount > 1;
  const inputs = (request.inputs ?? []).map((input) =>
    demote && input.kind === 'image' && input.role === 'first_frame'
      ? { ...input, role: 'reference' as const }
      : input
  );
  if (request.mode !== undefined) return { mode: request.mode, inputs };

  const has = (role: string) => inputs.some((input) => input.role === role);
  if (has('reference')) return { mode: 'multimodal_reference', inputs };
  if (has('first_frame') && has('last_frame')) return { mode: 'first_last_frames', inputs };
  if (has('first_frame')) return { mode: 'image_to_video', inputs };
  if (has('last_frame')) {
    throw new VideoRequestValidationError(
      'last_frame requires a first_frame input for Wokey video targets'
    );
  }
  return { mode: undefined, inputs };
}

export class WokeyVideoTransformer implements VideoGenerationTransformer {
  readonly name = 'wokey-videos';

  async buildCreateRequest(
    request: UnifiedVideoRequest,
    ctx: VideoCreateContext
  ): Promise<VideoUpstreamRequest> {
    rejectUnsupported('Wokey video targets', [
      ['size', request.size],
      ['seed', request.seed],
      ['generate_audio', request.generate_audio],
    ]);

    const required: Array<[string, unknown]> = [
      ['prompt', request.prompt],
      ['duration', request.duration],
      ['aspect_ratio', request.aspect_ratio],
      ['resolution', request.resolution],
    ];
    for (const [name, value] of required) {
      if (value === undefined || value === '') {
        throw new VideoRequestValidationError(`${name} is required by Wokey video targets`);
      }
    }

    const { mode, inputs } = resolveWokeyInputs(request);
    if (inputs.length > MAX_WOKEY_INPUTS) {
      throw new VideoRequestValidationError(
        `Wokey video targets accept at most ${MAX_WOKEY_INPUTS} inputs`
      );
    }
    // Uploaded bytes are already in memory; count them before any URL input is downloaded.
    let totalBytes = 0;
    for (const input of inputs) {
      if (input.source.type === 'bytes') totalBytes += input.source.data.length;
    }
    if (totalBytes > MAX_WOKEY_INPUT_TOTAL_BYTES) throw inputBudgetExceeded();
    const fields: Record<string, string | number> = {
      model: request.model,
      prompt: request.prompt!,
      duration_seconds: request.duration!,
      ratio: request.aspect_ratio!,
      video_resolution: request.resolution!,
    };
    if (mode !== undefined) fields.mode = mode;

    const headers = { 'Idempotency-Key': ctx.idempotencyKey };
    if (inputs.length === 0) {
      return { method: 'POST', url: '/videos', body: fields, headers };
    }

    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
    for (const input of inputs) {
      const loaded = await loadVideoInput(input, ctx.signal);
      if (input.source.type === 'url') {
        totalBytes += loaded.data.length;
        if (totalBytes > MAX_WOKEY_INPUT_TOTAL_BYTES) throw inputBudgetExceeded();
      }
      form.append(
        mediaFieldName(input.kind, input.role, mode),
        new Blob([loaded.data as Buffer<ArrayBuffer>], { type: loaded.mimeType }),
        loaded.filename
      );
    }
    return { method: 'POST', url: '/videos', body: form, headers };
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
      throw new VideoRequestValidationError('Wokey video jobs have a single output');
    }
    return { method: 'GET', url: `/videos/${encodeURIComponent(job.upstreamJobId)}/content` };
  }

  buildCancelRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest {
    return { method: 'DELETE', url: `/videos/${encodeURIComponent(job.upstreamJobId)}` };
  }

  buildDeleteRequest(job: VideoJobUpstreamRef): VideoUpstreamRequest {
    return { method: 'DELETE', url: `/videos/${encodeURIComponent(job.upstreamJobId)}` };
  }
}
