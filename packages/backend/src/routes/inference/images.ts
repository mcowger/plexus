import { FastifyInstance } from 'fastify';

import { getConfig } from '../../config';
import { Dispatcher } from '../../services/dispatch/dispatcher';
import { resolveModelMetadata } from '../../services/models/model-metadata-manager';
import { DebugManager } from '../../services/observability/debug-manager';
import { UsageStorageService } from '../../services/observability/usage-storage';
import { ImageTransformer } from '../../transformers';
import {
  formatOpenRouterImageResponse,
  imageReferenceFromBuffer,
  MAX_IMAGE_REFERENCES,
  validateOpenRouterRequest,
} from '../../transformers/image';
import { UnifiedImageGenerationRequest } from '../../types/unified';
import { UsageRecord } from '../../types/usage';
import { attachKeyAccessPolicy } from '../../utils/auth';
import { calculateCosts } from '../../utils/calculate-costs';
import { CLIENT_REQUEST_ID_HEADER, getClientRequestId } from '../../utils/client-request-id';
import { getClientIp } from '../../utils/ip';
import { logger } from '../../utils/logger';
import { sanitizeHeaders } from '../../utils/sanitize-headers';
import { wireEarlyDisconnectDetection, wireUpstreamTimeout } from '../../utils/timeout';
import {
  hasAttachedMultipartFields,
  isMultipartFileEntry,
  isMultipartValueEntry,
  readMultipartFileBuffer,
} from './_multipart';
import { discoverableModels } from './models';

/**
 * Normalised view of a multipart image-edit upload, shared by both ingress
 * shapes (fields attached to `request.body` and the streaming `request.parts()`
 * iterator).
 */
type MultipartEditUpload = {
  images: { buffer: Buffer; filename?: string; mimeType?: string }[];
  imageFieldNames: Set<string>;
  maskBuffer?: Buffer;
  maskFilename?: string;
  maskMimeType?: string;
  formFields: Record<string, any>;
};

/**
 * Collapse either multipart ingress shape into a single record so the edits
 * handler works both on the running server (fields attached to the body) and
 * against a raw `request.parts()` stream.
 */
async function extractImageEditUpload(request: any): Promise<MultipartEditUpload> {
  const upload: MultipartEditUpload = { formFields: {}, images: [], imageFieldNames: new Set() };

  const assignFile = (fieldname: string, entry: any, buffer: Buffer) => {
    if (fieldname === 'image' || fieldname === 'image[]') {
      upload.imageFieldNames.add(fieldname);
      upload.images.push({ buffer, filename: entry.filename, mimeType: entry.mimetype });
    } else if (fieldname === 'mask') {
      upload.maskBuffer = buffer;
      upload.maskFilename = entry.filename;
      upload.maskMimeType = entry.mimetype;
    }
  };

  if (hasAttachedMultipartFields(request?.body)) {
    for (const [name, raw] of Object.entries(request.body as Record<string, any>)) {
      const isImageKey = name === 'image' || name === 'image[]';
      const entries = Array.isArray(raw) ? (isImageKey ? raw : [raw[0]]) : [raw];
      for (const entry of entries) {
        if (isMultipartFileEntry(entry)) {
          const buffer = await readMultipartFileBuffer(entry);
          if (buffer) assignFile(entry.fieldname ?? name, entry, buffer);
        } else if (isMultipartValueEntry(entry)) {
          upload.formFields[entry.fieldname ?? name] = entry.value;
        }
      }
    }
    return upload;
  }

  if (typeof request?.parts !== 'function') return upload;

  for await (const part of request.parts()) {
    if (part.type === 'file') {
      // Every file stream has to be drained for busboy to keep emitting parts.
      const buffer = await part.toBuffer();
      assignFile(part.fieldname, part, buffer);
    } else {
      upload.formFields[part.fieldname] = part.value;
    }
  }

  return upload;
}

export async function registerImagesRoute(
  fastify: FastifyInstance,
  dispatcher: Dispatcher,
  usageStorage: UsageStorageService
) {
  /**
   * POST /v1/images/generations
   * OpenAI Compatible Image Generation Endpoint.
   * Accepts JSON body with prompt, model, and image generation parameters.
   */
  const imageGenerationHandler = async (request: any, reply: any) => {
    const requestId = crypto.randomUUID();
    const clientRequestId = getClientRequestId(request.headers);
    reply.header('x-request-id', requestId);
    if (clientRequestId) reply.header(CLIENT_REQUEST_ID_HEADER, clientRequestId);
    const startTime = Date.now();
    const abortController = new AbortController();
    const { signal, resolveTimeoutMs } = wireUpstreamTimeout(abortController);
    const disconnect = wireEarlyDisconnectDetection(request, abortController, requestId);

    let usageRecord: Partial<UsageRecord> = {
      requestId,
      clientRequestId,
      date: new Date().toISOString(),
      sourceIp: getClientIp(request),
      incomingApiType: 'images',
      startTime,
      isStreamed: false,
      responseStatus: 'pending',
    };

    // Emit 'started' event immediately - this allows frontend to show in-flight requests
    void usageStorage.emitStartedAsync(usageRecord);

    try {
      const body = (request.body ?? {}) as any;
      const isOpenRouterImageRoute = request.url?.split('?')[0] === '/v1/images';

      usageRecord.incomingModelAlias = body.model;
      usageRecord.apiKey = (request as any).keyName;
      usageRecord.attribution = (request as any).attribution || null;

      // Emit 'updated' event with parsed request details
      void usageStorage.emitUpdatedAsync({
        requestId,
        incomingModelAlias: body.model,
        apiKey: (request as any).keyName,
        attribution: (request as any).attribution || null,
      });

      logger.silly('Incoming Image Generation Request', body);

      // Start debug capture before parsing so malformed payloads are still traced.
      DebugManager.getInstance().startLog(requestId, body, sanitizeHeaders(request.headers as any));

      const transformer = new ImageTransformer();

      let unifiedRequest: UnifiedImageGenerationRequest;
      if (isOpenRouterImageRoute) {
        unifiedRequest = await transformer.parseOpenRouterGenerationRequest({
          ...body,
          requestId,
          incomingApiType: 'images',
          originalBody: body,
        });
      } else {
        // Same field validation as the OpenRouter-shaped route; only its
        // b64_json response_format default is route-specific.
        validateOpenRouterRequest(body);
        unifiedRequest = await transformer.parseGenerationRequest({
          ...body,
          requestId,
          incomingApiType: 'images',
          originalBody: body,
        });
      }
      unifiedRequest = attachKeyAccessPolicy(request, unifiedRequest);

      const unifiedResponse = await dispatcher.dispatchImageGenerations(
        unifiedRequest,
        signal,
        resolveTimeoutMs
      );
      const clientResponse = isOpenRouterImageRoute
        ? await formatOpenRouterImageResponse(unifiedResponse, signal)
        : unifiedResponse;

      // Emit 'updated' event with routing decision details
      void usageStorage.emitUpdatedAsync({
        requestId,
        provider: unifiedResponse.plexus?.provider,
        selectedModelName: unifiedResponse.plexus?.model,
        canonicalModelName: unifiedResponse.plexus?.canonicalModel,
      });

      usageRecord.provider = unifiedResponse.plexus?.provider;
      usageRecord.selectedModelName = unifiedResponse.plexus?.model;
      usageRecord.canonicalModelName = unifiedResponse.plexus?.canonicalModel;
      usageRecord.outgoingApiType = unifiedResponse.plexus?.apiType;
      usageRecord.isPassthrough = !isOpenRouterImageRoute;
      usageRecord.tokensInput =
        unifiedResponse.usage?.input_tokens ?? unifiedResponse.usage?.prompt_tokens ?? null;
      usageRecord.tokensOutput =
        unifiedResponse.usage?.output_tokens ?? unifiedResponse.usage?.completion_tokens ?? null;
      usageRecord.providerReportedCost = unifiedResponse.usage?.cost ?? null;
      usageRecord.durationMs = Date.now() - startTime;
      usageRecord.responseStatus = 'success';

      const pricing = unifiedResponse.plexus?.pricing;
      const providerDiscount = unifiedResponse.plexus?.providerDiscount;
      calculateCosts(usageRecord, pricing, providerDiscount);
      usageRecord.attemptCount = (unifiedResponse.plexus as any)?.attemptCount || 1;
      usageRecord.retryHistory =
        ((unifiedResponse.plexus as any)?.retryHistory as string | undefined) || null;

      void usageStorage.saveRequest(usageRecord as UsageRecord);

      DebugManager.getInstance().addTransformedResponse(requestId, {
        created: unifiedResponse.created,
        imageCount: unifiedResponse.data?.length || 0,
      });
      void DebugManager.getInstance().flush(requestId);

      // Remove internal plexus metadata before sending to client
      if (unifiedResponse.plexus) {
        delete (unifiedResponse as any).plexus;
      }

      return reply.send(clientResponse);
    } catch (e: any) {
      if (signal.aborted) {
        e = Object.assign(new Error('Client disconnected'), {
          routingContext: { ...e.routingContext, statusCode: 499, code: 'client_disconnected' },
        });
      }
      usageRecord.responseStatus = 'error';
      usageRecord.durationMs = Date.now() - startTime;
      usageRecord.attemptCount = e.routingContext?.attemptCount || usageRecord.attemptCount || 1;
      usageRecord.retryHistory = e.routingContext?.retryHistory || usageRecord.retryHistory || null;
      void usageStorage.saveRequest(usageRecord as UsageRecord);

      const errorDetails = {
        apiType: 'images',
        ...(e.routingContext || {}),
      };

      void usageStorage.saveError(requestId, e, errorDetails);
      void DebugManager.getInstance().flush(requestId);
      logger.error('Error processing image generation request', e);

      const statusCode = e.routingContext?.statusCode || 500;
      return reply.code(statusCode).send({
        error: {
          message: e.message,
          type:
            e.routingContext?.code || (statusCode === 400 ? 'invalid_request_error' : 'api_error'),
        },
      });
    } finally {
      disconnect.cleanup();
    }
  };

  fastify.post('/v1/images', imageGenerationHandler);
  fastify.post('/v1/images/generations', imageGenerationHandler);

  /** GET /v1/images/models: image-typed aliases from config, with catalog capabilities when known. */
  fastify.get('/v1/images/models', async (request) => {
    const config = getConfig();
    const data = discoverableModels(config, request)
      .filter(([, model]) => model.type === 'image')
      .map(([id, model]) => {
        const metadata = resolveModelMetadata(id, model, config.providers)?.metadata;
        return {
          id,
          object: 'model',
          type: 'image',
          ...(metadata?.name && { name: metadata.name }),
          ...metadata?.image,
        };
      });
    return { object: 'list', data };
  });

  /**
   * POST /v1/images/edits
   * OpenAI Compatible Image Editing Endpoint.
   * Accepts multipart/form-data with image file, prompt, and editing parameters.
   */
  fastify.post('/v1/images/edits', async (request, reply) => {
    const requestId = crypto.randomUUID();
    const clientRequestId = getClientRequestId(request.headers);
    reply.header('x-request-id', requestId);
    if (clientRequestId) reply.header(CLIENT_REQUEST_ID_HEADER, clientRequestId);
    const startTime = Date.now();
    const abortController = new AbortController();
    const { signal, resolveTimeoutMs } = wireUpstreamTimeout(abortController);
    const disconnect = wireEarlyDisconnectDetection(request, abortController, requestId);

    let usageRecord: Partial<UsageRecord> = {
      requestId,
      clientRequestId,
      date: new Date().toISOString(),
      sourceIp: getClientIp(request),
      incomingApiType: 'images',
      startTime,
      isStreamed: false,
      responseStatus: 'pending',
    };

    void usageStorage.emitStartedAsync(usageRecord);

    try {
      // Parse multipart/form-data from whichever shape the plugin produced.
      const { images, imageFieldNames, maskBuffer, maskMimeType, formFields } =
        await extractImageEditUpload(request);

      if (images.length === 0) {
        return reply.code(400).send({
          error: { message: 'Missing required field: image', type: 'validation_error' },
        });
      }

      if (images.length > MAX_IMAGE_REFERENCES) {
        return reply.code(400).send({
          error: {
            message: `Too many image references (max ${MAX_IMAGE_REFERENCES})`,
            type: 'validation_error',
          },
        });
      }

      if (imageFieldNames.size > 1) {
        return reply.code(400).send({
          error: {
            message: 'Send every image as either image or image[], not both',
            type: 'validation_error',
          },
        });
      }

      const refs = images.map((f) => imageReferenceFromBuffer(f.buffer, f.mimeType));

      if (!formFields.prompt) {
        return reply.code(400).send({
          error: { message: 'Missing required field: prompt', type: 'validation_error' },
        });
      }

      usageRecord.incomingModelAlias = formFields.model;
      usageRecord.apiKey = (request as any).keyName;
      usageRecord.attribution = (request as any).attribution || null;

      void usageStorage.emitUpdatedAsync({
        requestId,
        incomingModelAlias: formFields.model,
        apiKey: (request as any).keyName,
        attribution: (request as any).attribution || null,
      });

      logger.silly('Incoming Image Edit Request', {
        model: formFields.model,
        prompt: formFields.prompt?.substring(0, 100),
        referenceCount: images.length,
        filename: images[0]?.filename,
        hasMask: !!maskBuffer,
      });

      // Edits share the generation IR: every upload becomes an input
      // reference; the optional mask rides alongside it.
      const editSeed = formFields.seed ? parseInt(formFields.seed, 10) : undefined;
      const editFields = {
        model: formFields.model,
        prompt: formFields.prompt,
        n: formFields.n ? parseInt(formFields.n) : undefined,
        size: formFields.size,
        resolution: formFields.resolution,
        aspect_ratio: formFields.aspect_ratio,
        response_format: formFields.response_format,
        quality: formFields.quality,
        style: formFields.style,
        output_format: formFields.output_format,
        background: formFields.background,
        seed: editSeed,
      };
      // Same field validation as the generation routes, so bad multipart
      // values fail here as 400s instead of reaching the upstream.
      validateOpenRouterRequest(editFields);
      let unifiedRequest: UnifiedImageGenerationRequest = {
        ...editFields,
        input_references: refs,
        ...(maskBuffer ? { mask: imageReferenceFromBuffer(maskBuffer, maskMimeType) } : {}),
        user: formFields.user,
        requestId,
        incomingApiType: 'images',
        originalBody: formFields,
      };
      unifiedRequest = attachKeyAccessPolicy(request, unifiedRequest);

      DebugManager.getInstance().startLog(
        requestId,
        {
          model: formFields.model,
          prompt: formFields.prompt?.substring(0, 100),
          referenceCount: images.length,
          filename: images[0]?.filename,
          hasMask: !!maskBuffer,
          n: formFields.n,
          size: formFields.size,
        },
        sanitizeHeaders(request.headers as any)
      );

      const unifiedResponse = await dispatcher.dispatchImageGenerations(
        unifiedRequest,
        signal,
        resolveTimeoutMs
      );

      void usageStorage.emitUpdatedAsync({
        requestId,
        provider: unifiedResponse.plexus?.provider,
        selectedModelName: unifiedResponse.plexus?.model,
        canonicalModelName: unifiedResponse.plexus?.canonicalModel,
      });

      usageRecord.provider = unifiedResponse.plexus?.provider;
      usageRecord.selectedModelName = unifiedResponse.plexus?.model;
      usageRecord.canonicalModelName = unifiedResponse.plexus?.canonicalModel;
      usageRecord.outgoingApiType = unifiedResponse.plexus?.apiType;
      // The multipart body is translated into the image IR, never forwarded verbatim.
      usageRecord.isPassthrough = false;
      usageRecord.durationMs = Date.now() - startTime;
      usageRecord.responseStatus = 'success';

      const pricing = unifiedResponse.plexus?.pricing;
      const providerDiscount = unifiedResponse.plexus?.providerDiscount;
      calculateCosts(usageRecord, pricing, providerDiscount);
      usageRecord.attemptCount = (unifiedResponse.plexus as any)?.attemptCount || 1;
      usageRecord.retryHistory =
        ((unifiedResponse.plexus as any)?.retryHistory as string | undefined) || null;

      void usageStorage.saveRequest(usageRecord as UsageRecord);

      DebugManager.getInstance().addTransformedResponse(requestId, {
        created: unifiedResponse.created,
        imageCount: unifiedResponse.data?.length || 0,
      });
      void DebugManager.getInstance().flush(requestId);

      // Remove internal plexus metadata before sending to client
      if (unifiedResponse.plexus) {
        delete (unifiedResponse as any).plexus;
      }

      return reply.send(unifiedResponse);
    } catch (e: any) {
      if (signal.aborted) {
        e = Object.assign(new Error('Client disconnected'), {
          routingContext: { ...e.routingContext, statusCode: 499, code: 'client_disconnected' },
        });
      }
      usageRecord.responseStatus = 'error';
      usageRecord.durationMs = Date.now() - startTime;
      usageRecord.attemptCount = e.routingContext?.attemptCount || usageRecord.attemptCount || 1;
      usageRecord.retryHistory = e.routingContext?.retryHistory || usageRecord.retryHistory || null;
      void usageStorage.saveRequest(usageRecord as UsageRecord);

      const errorDetails = {
        apiType: 'images',
        ...(e.routingContext || {}),
      };

      void usageStorage.saveError(requestId, e, errorDetails);
      void DebugManager.getInstance().flush(requestId);
      logger.error('Error processing image edit request', e);

      const statusCode = e.routingContext?.statusCode || 500;
      return reply.code(statusCode).send({
        error: {
          message: e.message,
          type:
            e.routingContext?.code || (statusCode === 400 ? 'invalid_request_error' : 'api_error'),
        },
      });
    } finally {
      disconnect.cleanup();
    }
  });
}
