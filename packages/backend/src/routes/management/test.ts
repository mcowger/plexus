import { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getConfig, isKeyDisabled } from '../../config';
import { appendSkippedAttempt } from '../../services/dispatch/attempt-history';
import { isImageModelRoute } from '../../services/dispatch/image-model-bridge';
import { ProbeApiType, ProbeService } from '../../services/probes/probe-service';
import { selectTargetApiType } from '../../services/providers/provider-api-selection';
import type { QuotaEnforcer } from '../../services/quota/quota-enforcer';
import { attachQuotaContext, buildQuotaExceededError } from '../../services/quota/quota-middleware';
import { resolveRouteCandidates } from '../../services/routing/route-candidates';
import { RouteSelectionError } from '../../services/routing/router';
import type { UnifiedChatRequest } from '../../types/unified';
import { getApiBaseType } from '../../utils/api-format';
import { attachConfiguredKeyPolicy } from '../../utils/auth';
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

const routeTypes = new Set<string>([...VALID_API_TYPES, 'videos', 'transcriptions', 'completions']);

const routeInput = z.object({
  slug: z.string().trim().min(1),
  keyName: z.string().trim().min(1),
  apiType: z
    .string()
    .trim()
    .toLowerCase()
    .refine((type) => routeTypes.has(getApiBaseType(type)))
    .default('chat'),
});

export async function registerTestRoutes(
  fastify: FastifyInstance,
  probeService: ProbeService,
  quotaEnforcer?: QuotaEnforcer
) {
  fastify.post('/v0/management/test-route', async (request, reply) => {
    const parsed = routeInput.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: 'Expected slug, keyName and an optional valid apiType' });
    const { slug, keyName, apiType } = parsed.data;
    const config = getConfig();
    const key = Object.hasOwn(config.keys, keyName) ? config.keys[keyName] : undefined;
    if (!key) return reply.code(404).send({ error: 'Unknown API key name' });
    if (isKeyDisabled(key))
      return reply.code(403).send({ error: 'API key is disabled or expired' });

    const quota = (await quotaEnforcer?.loadQuotaContext(keyName)) ?? null;
    if (quota?.blockedGlobal)
      return reply
        .code(429)
        .send({ error: buildQuotaExceededError([quota.blockedGlobal]).message });
    const unified = attachQuotaContext(
      attachConfiguredKeyPolicy<UnifiedChatRequest>(
        key,
        {
          model: slug,
          incomingApiType: apiType,
          messages: [],
        },
        keyName
      ),
      quota
    );
    try {
      const routes = await resolveRouteCandidates(unified, [], null, appendSkippedAttempt, true);
      const targets = config.failover?.enabled === false ? routes.slice(0, 1) : routes;
      const imageBridge = isImageModelRoute(unified, routes, config);
      const candidates = targets
        .filter((route) => imageBridge || selectTargetApiType(route, apiType).targetApiType)
        .map(({ provider, model }) => ({ provider, model }));
      if (!candidates.length)
        return reply.code(503).send({ error: 'No compatible target available' });
      return { ...parsed.data, selected: candidates[0], candidates };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const context = 'routingContext' in error ? error.routingContext : null;
      if (
        context &&
        typeof context === 'object' &&
        'statusCode' in context &&
        typeof context.statusCode === 'number'
      ) {
        return reply.code(context.statusCode).send({ error: error.message });
      }
      if (error instanceof RouteSelectionError)
        return reply.code(error.previewStatus).send({ error: error.message });
      throw error;
    }
  });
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
