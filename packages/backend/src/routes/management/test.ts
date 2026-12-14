import { FastifyInstance } from 'fastify';

import { ProbeApiType, ProbeService } from '../../services/probes/probe-service';
import { getClientIp } from '../../utils/ip';
import { logger } from '../../utils/logger';

const VALID_API_TYPES: ProbeApiType[] = [
  'chat',
  'messages',
  'gemini',
  'responses',
  'embeddings',
  'images',
  'decisions',
  'speech',
  'oauth',
];

export async function registerTestRoutes(fastify: FastifyInstance, probeService: ProbeService) {
  /**
   * POST /v0/management/test
   * Test a model with a canonical probe request. Delegates to
   * ProbeService.runProbe with source='manual'.
   *
   * With `provider`, the probe targets `direct/<provider>/<model>` and
   * bypasses alias resolution. Without it, `model` is an alias slug resolved
   * through the normal routing path.
   *
   * NOTE: probes run through the ordinary dispatch path, so the default
   * `apiType: 'chat'` on an IMAGE-typed model is auto-bridged to an image
   * generation (services/dispatch/image-model-bridge.ts) — i.e. testing an
   * image model without passing `apiType: 'images'` really does generate an
   * image (and bills for it), rather than failing as a protocol mismatch.
   */
  fastify.post('/v0/management/test', async (request, reply) => {
    const body = (request.body ?? {}) as { provider?: string; model?: string; apiType?: string };

    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      return reply.code(400).send({
        success: false,
        error: 'model is required',
      });
    }

    // A present-but-blank provider is a client bug: silently treating it as
    // omitted would run a routed alias test instead of the requested direct
    // test. Omitted (undefined) is the only alias-routing form.
    let provider: string | undefined;
    if (body.provider !== undefined) {
      if (typeof body.provider !== 'string' || !body.provider.trim()) {
        return reply.code(400).send({
          success: false,
          error: 'provider must be a non-empty string when supplied; omit it to test an alias',
        });
      }
      provider = body.provider.trim();
      // Direct routing splits `direct/<provider>/<model>` on the first slash,
      // so a slash-containing provider would silently target a different
      // provider/model than the response reports.
      if (provider.includes('/')) {
        return reply.code(400).send({
          success: false,
          error: "provider must not contain '/' for direct tests",
        });
      }
    }

    if (body.apiType !== undefined && typeof body.apiType !== 'string') {
      return reply.code(400).send({
        success: false,
        error: 'apiType must be a string when supplied',
      });
    }

    const apiType = (
      typeof body.apiType === 'string' ? body.apiType.trim().toLowerCase() : 'chat'
    ) as ProbeApiType;

    if (apiType === ('transcriptions' as ProbeApiType)) {
      return reply.code(400).send({
        success: false,
        error:
          'Cannot test transcriptions API via test endpoint - requires file upload. Use the actual /v1/audio/transcriptions endpoint to test.',
      });
    }

    if (!VALID_API_TYPES.includes(apiType)) {
      return reply.code(400).send({
        success: false,
        error: `Invalid API type: ${apiType}. Must be one of: ${VALID_API_TYPES.join(', ')}`,
      });
    }

    logger.debug(
      `Test endpoint: probing ${provider ? `direct/${provider}/${model}` : model} via ${apiType}`
    );

    const result = await probeService.runProbe({
      provider,
      model,
      apiType,
      source: 'manual',
      sourceIp: getClientIp(request),
    });

    if (result.success) {
      return reply.code(200).send({
        success: true,
        durationMs: result.durationMs,
        apiType: result.apiType,
        response: result.response,
        provider: result.provider,
        model: result.model,
        mode: result.mode,
        target: result.target,
      });
    }

    return reply.code(200).send({
      success: false,
      error: result.error || 'Unknown error',
      durationMs: result.durationMs,
      apiType: result.apiType,
      mode: result.mode,
      target: result.target,
    });
  });
}
