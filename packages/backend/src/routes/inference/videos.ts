import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { getConfig, getVideoSettings } from '../../config';
import type { Dispatcher } from '../../services/dispatch/dispatcher';
import { VideoGenerationTransformerFactory } from '../../services/dispatch/video-transformer-factory';
import { resolveModelMetadata } from '../../services/models/model-metadata-manager';
import { DebugManager } from '../../services/observability/debug-manager';
import type { UsageStorageService } from '../../services/observability/usage-storage';
import type { QuotaEnforcer } from '../../services/quota/quota-enforcer';
import { attachQuotaContext, checkQuotaMiddleware } from '../../services/quota/quota-middleware';
import { finalizeVideoJob } from '../../services/videos/video-job-finalize';
import type { VideoJobStorageService } from '../../services/videos/video-job-storage';
import { cancelVideoUpstreamJob, fetchVideoUpstream } from '../../services/videos/video-upstream';
import {
  formatVideoDeleted,
  formatVideoJob,
  formatVideoJobList,
  parseVideoCreateRequest,
  type VideoIngressInput,
} from '../../transformers/videos/ingress';
import { resolutionFromSize } from '../../transformers/videos/openai';
import type { UsageRecord } from '../../types/usage';
import {
  isTerminalVideoStatus,
  type VideoJobRecord,
  type VideoJobUpstreamRef,
  VideoRequestValidationError,
} from '../../types/video';
import { attachKeyAccessPolicy } from '../../utils/auth';
import { CLIENT_REQUEST_ID_HEADER, getClientRequestId } from '../../utils/client-request-id';
import { getClientIp } from '../../utils/ip';
import { logger } from '../../utils/logger';
import { getRequestBaseUrl } from '../../utils/public-origin';
import { sanitizeHeaders } from '../../utils/sanitize-headers';
import { wireEarlyDisconnectDetection, wireUpstreamTimeout } from '../../utils/timeout';
import { collectMultipartUpload } from './_multipart';
import { saveQuotaBlockedUsage, saveQuotaExceededUsage } from './_quota-error';
import { discoverableModels } from './models';

type JobParams = { Params: { id: string } };

type RoutingContext = { statusCode?: number; code?: string; body?: unknown };

function authOf(request: FastifyRequest): {
  apiKey: string | null;
  attribution: string | null;
} {
  const authed = request as FastifyRequest & {
    keyName?: string;
    attribution?: string;
  };
  return {
    apiKey: authed.keyName ?? null,
    attribution: authed.attribution ?? null,
  };
}

function routingOf(e: unknown): RoutingContext | undefined {
  if (e && typeof e === 'object' && 'routingContext' in e) {
    return e.routingContext as RoutingContext | undefined;
  }
  return undefined;
}

function sendError(reply: FastifyReply, e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  const routing = routingOf(e);
  if (routing?.code === 'quota_exceeded' && routing.body !== undefined) {
    return reply.code(429).send(routing.body);
  }
  const statusCode = routing?.statusCode ?? 500;
  return reply.code(statusCode).send({
    error: {
      message,
      type: routing?.code ?? (statusCode === 400 ? 'invalid_request_error' : 'api_error'),
    },
  });
}

/** Jobs are private to the API key that created them; other keys see 404. */
async function loadOwnedJob(
  videoJobs: VideoJobStorageService,
  id: string,
  apiKey: string | null
): Promise<VideoJobRecord> {
  const job = await videoJobs.get(id);
  if (!job || job.apiKey !== apiKey) {
    throw new VideoRequestValidationError(`Video ${id} not found`, 404);
  }
  return job;
}

function upstreamRef(job: VideoJobRecord): VideoJobUpstreamRef {
  return {
    upstreamJobId: job.upstreamJobId,
    upstreamPollUrl: job.upstreamPollUrl,
    outputCount: job.outputCount,
  };
}

function jobTarget(job: VideoJobRecord) {
  return {
    provider: job.provider,
    model: job.targetModel,
    targetApiType: job.targetApiType,
  };
}

function parseIndex(raw: unknown): number {
  if (raw === undefined) return 0;
  const index = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(index)) {
    throw new VideoRequestValidationError('index must be a non-negative integer');
  }
  return index;
}

function upstreamFailure(action: string, jobId: string, status: number) {
  return new VideoRequestValidationError(
    `Upstream ${action} for ${jobId} failed with status ${status}`,
    502,
    'upstream_invalid_response'
  );
}

function parseLimit(raw: unknown): number {
  if (raw === undefined) return 20;
  const limit = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new VideoRequestValidationError('limit must be an integer between 1 and 100');
  }
  return limit;
}

/** Headers copied from the upstream content response onto the client reply. */
const CONTENT_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

/**
 * Debug-log view of a create request. Multipart uploads hold file buffers, so only file
 * metadata is captured for them.
 */
function debugBodyOf(input: VideoIngressInput): unknown {
  if (input.kind === 'json') return input.body;
  return {
    ...input.fields,
    files: input.files.map((file) => ({
      fieldname: file.fieldname,
      filename: file.filename,
      mimeType: file.mimeType,
      bytes: file.data.byteLength,
    })),
  };
}

/**
 * Stores a job whose upstream create already succeeded. The insert is retried once; if it still
 * fails, the job is cancelled upstream on a best-effort basis and a 500 naming the upstream job
 * id is thrown, so the client does not retry into a second paid generation.
 */
async function persistCreatedJob(videoJobs: VideoJobStorageService, job: VideoJobRecord) {
  try {
    await videoJobs.insert(job);
    return;
  } catch (firstError) {
    logger.warn(`Video job ${job.id} insert failed; retrying once`, firstError);
  }
  try {
    await videoJobs.insert(job);
  } catch (retryError) {
    logger.error(
      `Video job ${job.id} was created upstream as ${job.upstreamJobId} but could not be stored`,
      retryError
    );
    let cancelled = true;
    try {
      await cancelVideoUpstreamJob(jobTarget(job), upstreamRef(job));
    } catch (cancelError) {
      cancelled = false;
      logger.error(`Upstream cancel of orphaned video ${job.upstreamJobId} failed`, cancelError);
    }
    const outcome = cancelled
      ? 'it was cancelled upstream'
      : 'it could not be cancelled and must be cancelled manually';
    throw new VideoRequestValidationError(
      `Video job was created upstream as ${job.upstreamJobId} but could not be saved; ${outcome}`,
      500,
      'api_error'
    );
  }
}

export async function registerVideosRoute(
  fastify: FastifyInstance,
  dispatcher: Dispatcher,
  usageStorage: UsageStorageService,
  videoJobs: VideoJobStorageService,
  quotaEnforcer?: QuotaEnforcer
) {
  /**
   * POST /v1/videos
   * Accepts JSON or multipart bodies, dispatches one upstream create attempt,
   * and persists the job for polling.
   */
  fastify.post('/v1/videos', async (request, reply) => {
    const requestId = crypto.randomUUID();
    const clientRequestId = getClientRequestId(request.headers);
    reply.header('x-request-id', requestId);
    if (clientRequestId) reply.header(CLIENT_REQUEST_ID_HEADER, clientRequestId);
    const startTime = Date.now();
    const abortController = new AbortController();
    const { signal, resolveTimeoutMs } = wireUpstreamTimeout(abortController);
    const disconnect = wireEarlyDisconnectDetection(request, abortController, requestId);
    const { apiKey, attribution } = authOf(request);

    const usageRecord: Partial<UsageRecord> = {
      requestId,
      clientRequestId,
      date: new Date().toISOString(),
      sourceIp: getClientIp(request),
      incomingApiType: 'videos',
      startTime,
      isStreamed: false,
      responseStatus: 'pending',
      apiKey,
      attribution,
    };
    void usageStorage.emitStartedAsync(usageRecord);

    try {
      let input: VideoIngressInput;
      if (request.headers['content-type']?.includes('multipart/form-data')) {
        const upload = await collectMultipartUpload(request);
        input = {
          kind: 'multipart',
          fields: upload.fields,
          files: upload.files,
        };
      } else {
        input = { kind: 'json', body: request.body };
      }

      let unified = parseVideoCreateRequest(input);
      DebugManager.getInstance().startLog(
        requestId,
        debugBodyOf(input),
        sanitizeHeaders(request.headers)
      );
      usageRecord.incomingModelAlias = unified.model;
      usageRecord.incomingApiType = unified.incomingApiType;
      void usageStorage.emitUpdatedAsync({
        requestId,
        incomingModelAlias: unified.model,
        incomingApiType: unified.incomingApiType,
        apiKey,
        attribution,
      });

      if (quotaEnforcer) {
        const quotaCheck = await checkQuotaMiddleware(request, reply, quotaEnforcer);
        if (!quotaCheck.ok) {
          saveQuotaBlockedUsage(usageRecord, usageStorage, requestId, startTime);
          return;
        }
        unified = attachQuotaContext(unified, quotaCheck.context);
      }
      unified = attachKeyAccessPolicy(request, unified);

      const jobId = `video_${crypto.randomUUID()}`;
      const result = await dispatcher.dispatchVideoCreate(unified, jobId, signal, resolveTimeoutMs);
      const { create } = result;
      const update = create.update;
      const now = Date.now();
      const isTerminal = isTerminalVideoStatus(update.status);
      // A create that is already terminal is inserted non-terminal so finalize runs exactly once.
      const insertStatus = isTerminal ? 'queued' : update.status;

      const size = update.size ?? unified.size;
      const sizeResolution = size ? resolutionFromSize(size) : undefined;
      const job: VideoJobRecord = {
        id: jobId,
        requestId,
        apiKey,
        attribution,
        dialect: unified.dialect,
        incomingAlias: unified.model,
        provider: result.provider,
        targetModel: result.targetModel,
        targetApiType: result.targetApiType,
        canonicalModel: result.canonicalModel ?? null,
        upstreamJobId: create.upstreamJobId,
        upstreamPollUrl: create.upstreamPollUrl ?? null,
        status: insertStatus,
        progress: update.progress ?? null,
        outputCount: update.outputCount ?? null,
        error: update.error ?? null,
        prompt: unified.prompt ?? null,
        durationSeconds: update.durationSeconds ?? unified.duration ?? null,
        resolution: update.resolution ?? unified.resolution ?? sizeResolution ?? null,
        aspectRatio: update.aspectRatio ?? unified.aspect_ratio ?? null,
        size: update.size ?? unified.size ?? null,
        hasAudio: update.hasAudio ?? unified.generate_audio ?? null,
        pricing: result.pricing ?? null,
        providerDiscount: result.providerDiscount ?? null,
        usageSnapshot: {
          ...usageRecord,
          provider: result.provider,
          selectedModelName: result.targetModel,
          canonicalModelName: result.canonicalModel,
          outgoingApiType: result.targetApiType,
          attemptCount: result.attemptCount,
          retryHistory: result.retryHistory ?? null,
        },
        cost: update.cost ?? null,
        costSource: update.cost === undefined ? null : 'provider',
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        expiresAt: update.expiresAt ?? null,
        // Terminal creates are inserted with a future poll time so the poller leaves them to finalize.
        nextPollAt: Math.max(
          now + getVideoSettings().pollIntervalSeconds * 1000,
          update.nextPollAt ?? 0
        ),
        pollFailures: 0,
        contentDeletedAt: null,
      };
      await persistCreatedJob(videoJobs, job);

      // The job exists upstream and in storage from here on. Follow-up failures are logged and
      // the poller reconciles the job, so the client still gets its 202.
      let stored: VideoJobRecord | null | undefined;
      try {
        if (isTerminal) {
          await finalizeVideoJob({ videoJobs, usageStorage, quotaEnforcer }, job, update);
        } else {
          await usageStorage.saveRequest(job.usageSnapshot as UsageRecord);
        }
        void usageStorage.emitUpdatedAsync({
          requestId,
          provider: result.provider,
          selectedModelName: result.targetModel,
          canonicalModelName: result.canonicalModel,
        });
        stored = await videoJobs.get(jobId);
      } catch (postError) {
        logger.error(`Video job ${jobId} is stored; post-insert step failed`, postError);
      }
      void DebugManager.getInstance().flush(requestId);
      return reply.code(202).send(formatVideoJob(stored ?? job, getRequestBaseUrl(request)));
    } catch (e: unknown) {
      if (signal.aborted) {
        logger.warn(`Client disconnected during video create ${requestId}`);
      }
      usageRecord.responseStatus = 'error';
      usageRecord.durationMs = Date.now() - startTime;
      const routing = routingOf(e);
      if (routing?.code === 'quota_exceeded') {
        saveQuotaExceededUsage(e, 'videos', usageRecord, usageStorage, requestId, startTime);
      } else {
        void usageStorage.saveRequest(usageRecord as UsageRecord);
        void usageStorage.saveError(requestId, e as Error, {
          apiType: 'videos',
          ...routing,
        });
        void DebugManager.getInstance().flush(requestId);
      }
      logger.error('Error processing video create request', e);
      return sendError(reply, e);
    } finally {
      disconnect.cleanup();
    }
  });

  /** GET /v1/videos/models: video-typed aliases from config, with catalog capabilities when known. */
  fastify.get('/v1/videos/models', async (request) => {
    const config = getConfig();
    const data = discoverableModels(config, request)
      .filter(([, model]) => model.type === 'video')
      .map(([id, model]) => {
        const metadata = resolveModelMetadata(id, model, config.providers)?.metadata;
        return {
          id,
          object: 'model',
          type: 'video',
          ...(metadata?.name && { name: metadata.name }),
          ...metadata?.video,
        };
      });
    return { object: 'list', data };
  });

  /** GET /v1/videos: newest first, cursors are job ids. */
  fastify.get<{
    Querystring: { limit?: string; after?: string; before?: string };
  }>('/v1/videos', async (request, reply) => {
    const { apiKey } = authOf(request);
    try {
      const { limit, after, before } = request.query;
      const page = await videoJobs.listByApiKey(apiKey, {
        limit: parseLimit(limit),
        after,
        before,
      });
      return formatVideoJobList(page.data, getRequestBaseUrl(request), page.hasMore);
    } catch (e: unknown) {
      return sendError(reply, e);
    }
  });

  /** GET /v1/videos/:id */
  fastify.get<JobParams>('/v1/videos/:id', async (request, reply) => {
    const { apiKey } = authOf(request);
    try {
      const job = await loadOwnedJob(videoJobs, request.params.id, apiKey);
      return formatVideoJob(job, getRequestBaseUrl(request));
    } catch (e: unknown) {
      return sendError(reply, e);
    }
  });

  /**
   * DELETE /v1/videos/:id
   * Non-terminal jobs: forward cancel upstream (the poller finalizes the job once
   * upstream reports the cancellation). Completed jobs: delete stored content
   * upstream when supported and mark it deleted. Other terminal jobs: 409.
   */
  fastify.delete<JobParams>('/v1/videos/:id', async (request, reply) => {
    const { apiKey } = authOf(request);
    const abort = new AbortController();
    const disconnect = wireEarlyDisconnectDetection(request, abort, request.id);
    try {
      const job = await loadOwnedJob(videoJobs, request.params.id, apiKey);
      const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
      const ref = upstreamRef(job);

      if (!isTerminalVideoStatus(job.status)) {
        if (!transformer.buildCancelRequest) {
          throw new VideoRequestValidationError(
            `Video ${job.id} cannot be cancelled on ${job.targetApiType}`,
            409
          );
        }
        const cancel = await fetchVideoUpstream(
          jobTarget(job),
          transformer.buildCancelRequest(ref),
          { signal: abort.signal }
        );
        if (!cancel.ok) {
          await cancel.body?.cancel().catch(() => {});
          throw upstreamFailure('cancel', job.id, cancel.status);
        }
        const cancelUpdate = transformer.parseStatusResponse(await cancel.json());
        if (isTerminalVideoStatus(cancelUpdate.status)) {
          await finalizeVideoJob({ videoJobs, usageStorage, quotaEnforcer }, job, cancelUpdate);
        }
        const current = await videoJobs.get(job.id);
        return formatVideoJob(current ?? job, getRequestBaseUrl(request));
      }

      if (job.status === 'completed' && job.contentDeletedAt !== null) {
        return formatVideoDeleted(job);
      }
      if (job.status !== 'completed') {
        throw new VideoRequestValidationError(
          `Video ${job.id} is ${job.status}; nothing to delete`,
          409
        );
      }

      if (transformer.buildDeleteRequest) {
        const remove = await fetchVideoUpstream(
          jobTarget(job),
          transformer.buildDeleteRequest(ref),
          { signal: abort.signal }
        );
        if (!remove.ok) {
          await remove.body?.cancel().catch(() => {});
          throw upstreamFailure('delete', job.id, remove.status);
        }
      }
      await videoJobs.update(job.id, { contentDeletedAt: Date.now() });
      return formatVideoDeleted(job);
    } catch (e: unknown) {
      return sendError(reply, e);
    } finally {
      disconnect.cleanup();
    }
  });

  /**
   * GET /v1/videos/:id/content?index=N
   * Streams one upstream output through Plexus; nothing is stored locally.
   */
  fastify.get<JobParams & { Querystring: { index?: string; variant?: string } }>(
    '/v1/videos/:id/content',
    async (request, reply) => {
      const { apiKey } = authOf(request);
      const abort = new AbortController();
      const disconnect = wireEarlyDisconnectDetection(request, abort, request.id);
      reply.raw.once('close', disconnect.cleanup);
      try {
        const job = await loadOwnedJob(videoJobs, request.params.id, apiKey);
        if (job.status !== 'completed') {
          throw new VideoRequestValidationError(
            `Video ${job.id} is ${job.status}; no content`,
            404
          );
        }
        if (job.contentDeletedAt !== null) {
          throw new VideoRequestValidationError(`Content for ${job.id} was deleted`, 410);
        }
        if (request.query.variant !== undefined && request.query.variant !== 'video') {
          throw new VideoRequestValidationError("variant must be 'video'");
        }
        const index = parseIndex(request.query.index);
        if (index >= (job.outputCount ?? 0)) {
          throw new VideoRequestValidationError(`Video ${job.id} has no output ${index}`, 404);
        }

        const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
        const range = request.headers.range;
        const upstream = await fetchVideoUpstream(
          jobTarget(job),
          transformer.buildContentRequest(upstreamRef(job), index),
          {
            headers: typeof range === 'string' ? { range } : undefined,
            signal: abort.signal,
          }
        );

        if (!upstream.ok || !upstream.body) {
          await upstream.body?.cancel().catch(() => {});
          if (upstream.status === 404 || upstream.status === 410) {
            throw new VideoRequestValidationError(
              `Content for ${job.id} is unavailable upstream`,
              upstream.status
            );
          }
          throw new VideoRequestValidationError(
            `Upstream content request failed with status ${upstream.status}`,
            502,
            'upstream_invalid_response'
          );
        }

        for (const name of CONTENT_HEADERS) {
          const value = upstream.headers.get(name);
          if (value) reply.header(name, value);
        }
        reply.code(upstream.status);
        return reply.send(Readable.fromWeb(upstream.body as unknown as WebReadableStream));
      } catch (e: unknown) {
        return sendError(reply, e);
      }
    }
  );
}
