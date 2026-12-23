import { promisify } from 'node:util';
import { gunzip, zstdDecompress } from 'node:zlib';

import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { getConfig, type KeyConfig, type ProviderConfig } from '../../config';
import { OAuthAuthManager } from '../../services/oauth/oauth-auth-manager';
import { STENCIL_ORIGIN, STENCIL_PROVIDER_ID, stencilHeaders } from '../../services/oauth/stencil';
import { UsageStorageService } from '../../services/observability/usage-storage';
import { QuotaEnforcer } from '../../services/quota/quota-enforcer';
import { buildQuotaExceededBody, recordQuotaUsage } from '../../services/quota/quota-middleware';
import { providerAllowsKey } from '../../services/routing/key-access-policy';
import { listAllowsAny } from '../../services/routing/scope-match';
import { UsageRecord } from '../../types/usage';
import { configuredKeyPolicy } from '../../utils/auth';
import { CLIENT_REQUEST_ID_HEADER, getClientRequestId } from '../../utils/client-request-id';
import { getClientIp } from '../../utils/ip';
import { logger } from '../../utils/logger';
import { applyProviderReportedCost } from '../../utils/provider-cost';
import { wireEarlyDisconnectDetection, wireUpstreamTimeout } from '../../utils/timeout';
import { saveQuotaBlockedUsage } from './_quota-error';

const SPOTLIGHT_URL = `${STENCIL_ORIGIN}/v1/spotlight`;
const SPOTLIGHT_BODY_LIMIT = 32 * 1024 * 1024;
/** Assumed for access and quota scoping when a ranking names no model. */
const SPOTLIGHT_DEFAULT_MODEL = 'whiskers-latest';
const FORWARDED_ENCODINGS: Record<string, true> = { identity: true, gzip: true, zstd: true };
// The upstream x-request-id is left out: clients correlate on the Plexus request id.
const RELAYED_HEADERS = ['content-type', 'retry-after', 'stencil-billed-to'];

const DECOMPRESSORS = { gzip: promisify(gunzip), zstd: promisify(zstdDecompress) };

interface SpotlightResponseBody {
  model?: string;
  usage?: { input_tokens?: number };
}

interface AuthedRequest extends FastifyRequest {
  keyName?: string;
  keyConfig?: KeyConfig;
  attribution?: string;
}

interface SpotlightTarget {
  providerId: string;
  provider: ProviderConfig;
}

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

/** First enabled Stencil provider the key may use; replies with the error when there is none. */
function selectProvider(request: FastifyRequest, reply: FastifyReply): SpotlightTarget | null {
  const { keyName, keyConfig } = request as AuthedRequest;
  const policy = configuredKeyPolicy(keyConfig);
  let denied = false;

  for (const [providerId, provider] of Object.entries(getConfig().providers)) {
    if (provider.oauth_provider !== STENCIL_PROVIDER_ID || provider.enabled === false) continue;
    if (providerAllowsKey(providerId, provider, keyName, policy)) return { providerId, provider };
    denied = true;
  }

  if (denied) {
    fail(reply, 403, 'access_denied', 'Key is not allowed to access any Stencil provider');
  } else {
    fail(reply, 404, 'provider_not_found', 'No enabled Stencil provider is configured');
  }
  return null;
}

/**
 * The model a ranking names, which key model lists and model-scoped quotas are
 * checked against. Reads a decoded copy; the original bytes are what is forwarded.
 */
async function readRequestedModel(body: Buffer, encoding: string | undefined): Promise<string> {
  const coding = encoding?.toLowerCase();
  const decoded =
    coding === 'gzip' || coding === 'zstd'
      ? await DECOMPRESSORS[coding](body, { maxOutputLength: SPOTLIGHT_BODY_LIMIT })
      : body;
  const model = JSON.parse(decoded.toString('utf8'))?.model;
  return typeof model === 'string' && model ? model : SPOTLIGHT_DEFAULT_MODEL;
}

async function fetchSpotlight(
  request: FastifyRequest,
  target: SpotlightTarget,
  signal: AbortSignal,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: Buffer }
) {
  const auth = OAuthAuthManager.getInstance();
  const account = target.provider.oauth_account;
  const sessionId = request.headers['x-session-id'];
  const send = (token: string) =>
    fetch(SPOTLIGHT_URL, {
      method: init.method,
      headers: {
        ...stencilHeaders(token, typeof sessionId === 'string' ? sessionId : undefined),
        ...init.headers,
        ...target.provider.headers,
      },
      // Fastify request buffers are ArrayBuffer-backed; the cast only satisfies BodyInit.
      body: init.body as Uint8Array<ArrayBuffer> | undefined,
      signal,
    });

  let response = await send(await auth.getApiKey(STENCIL_PROVIDER_ID, account));
  if (response.status === 401) {
    // Revoked upstream before its local expiry: refresh once and retry.
    await response.body?.cancel();
    response = await send(
      await auth.getApiKey(STENCIL_PROVIDER_ID, account, { forceRefresh: true, signal })
    );
  }
  // Buffer inside the caller's abort scope so the timeout covers the body too.
  return { response, body: Buffer.from(await response.arrayBuffer()) };
}

function relay(reply: FastifyReply, response: Response, body: Buffer) {
  for (const name of RELAYED_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) reply.header(name, value);
  }
  reply.code(response.status);
  return reply.send(body.length > 0 ? body : undefined);
}

function classifyFailure(error: unknown, clientSignal: AbortSignal) {
  if (clientSignal.aborted) {
    return { status: 499, code: 'client_disconnected', message: 'Client disconnected' };
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { status: 504, code: 'upstream_timeout', message: 'Stencil request timed out' };
  }
  return {
    status: 502,
    code: 'upstream_error',
    message: error instanceof Error ? error.message : String(error),
  };
}

export async function registerSpotlightRoute(
  fastify: FastifyInstance,
  usageStorage: UsageStorageService,
  quotaEnforcer?: QuotaEnforcer
) {
  // Encapsulated: the raw parser and error envelope must not leak to other routes.
  await fastify.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) =>
      done(null, body)
    );
    scope.setErrorHandler((error: FastifyError, _request, reply) => {
      const status = error.statusCode || 500;
      const code =
        status === 413
          ? 'payload_too_large'
          : status === 415
            ? 'unsupported_media_type'
            : 'api_error';
      return fail(reply, status, code, error.message);
    });

    scope.get('/v1/spotlight', async (request, reply) => {
      const target = selectProvider(request, reply);
      if (!target) return reply;

      const abortController = new AbortController();
      const { signal, resolveTimeoutMs } = wireUpstreamTimeout(abortController);
      const disconnect = wireEarlyDisconnectDetection(request, abortController, request.id);
      try {
        const { response, body } = await fetchSpotlight(
          request,
          target,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(resolveTimeoutMs(target.provider.timeoutMs)),
          ]),
          { method: 'GET' }
        );
        return relay(reply, response, body);
      } catch (error) {
        logger.error('Error processing spotlight access check', error);
        const failure = classifyFailure(error, signal);
        return fail(reply, failure.status, failure.code, failure.message);
      } finally {
        disconnect.cleanup();
      }
    });

    scope.post(
      '/v1/spotlight',
      {
        bodyLimit: SPOTLIGHT_BODY_LIMIT,
        // Reject unsupported encodings before buffering the body.
        onRequest: async (request, reply) => {
          const encoding = request.headers['content-encoding'];
          if (
            encoding !== undefined &&
            !Object.hasOwn(FORWARDED_ENCODINGS, encoding.toLowerCase())
          ) {
            return fail(
              reply,
              415,
              'unsupported_media_type',
              `Unsupported content-encoding '${encoding}'; use identity, gzip or zstd`
            );
          }
        },
      },
      async (request, reply) => {
        const requestId = crypto.randomUUID();
        const clientRequestId = getClientRequestId(request.headers);
        reply.header('x-request-id', requestId);
        if (clientRequestId) reply.header(CLIENT_REQUEST_ID_HEADER, clientRequestId);

        const target = selectProvider(request, reply);
        if (!target) return reply;
        const { providerId, provider } = target;
        const keyName = (request as AuthedRequest).keyName;

        const rawBody = request.body as Buffer | undefined;
        let model: string;
        try {
          if (!rawBody) throw new Error('empty body');
          model = await readRequestedModel(rawBody, request.headers['content-encoding']);
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
            ? fail(reply, 413, 'payload_too_large', 'Decompressed body exceeds the limit')
            : fail(reply, 400, 'invalid_request', 'Body must be a JSON object');
        }
        const policy = configuredKeyPolicy((request as AuthedRequest).keyConfig);
        if (!listAllowsAny(policy?.allowedModels, policy?.excludedModels, [model])) {
          return fail(reply, 403, 'access_denied', `Key is not allowed to access model '${model}'`);
        }

        const startTime = Date.now();
        const usageRecord: Partial<UsageRecord> = {
          requestId,
          clientRequestId,
          date: new Date().toISOString(),
          sourceIp: getClientIp(request),
          apiKey: keyName,
          attribution: (request as AuthedRequest).attribution || null,
          incomingApiType: 'spotlight',
          outgoingApiType: 'spotlight',
          provider: providerId,
          incomingModelAlias: model,
          selectedModelName: model,
          canonicalModelName: model,
          // Quota recompute only counts rows that name their final attempt.
          finalAttemptProvider: providerId,
          finalAttemptModel: model,
          attemptCount: 1,
          isStreamed: false,
          isPassthrough: true,
          startTime,
          responseStatus: 'pending',
        };
        void usageStorage.emitStartedAsync(usageRecord);

        if (quotaEnforcer && keyName) {
          const context = await quotaEnforcer.loadQuotaContext(keyName);
          const blocking =
            context?.blockedGlobal ??
            QuotaEnforcer.filterCandidates(context, [{ provider: providerId, model }]).blocked[0]
              ?.quota;
          if (blocking) {
            saveQuotaBlockedUsage(usageRecord, usageStorage, requestId, startTime);
            return reply.code(429).send(buildQuotaExceededBody([blocking]));
          }
        }

        const abortController = new AbortController();
        const { signal, resolveTimeoutMs } = wireUpstreamTimeout(abortController);
        const disconnect = wireEarlyDisconnectDetection(request, abortController, requestId);
        try {
          const encoding = request.headers['content-encoding'];
          const { response, body } = await fetchSpotlight(
            request,
            target,
            AbortSignal.any([signal, AbortSignal.timeout(resolveTimeoutMs(provider.timeoutMs))]),
            {
              method: 'POST',
              headers: {
                'content-type': request.headers['content-type'] ?? 'application/json',
                ...(encoding !== undefined ? { 'content-encoding': encoding } : {}),
              },
              body: rawBody,
            }
          );

          usageRecord.durationMs = Date.now() - startTime;
          if (response.ok) {
            usageRecord.responseStatus = 'success';
            try {
              const parsed: SpotlightResponseBody = JSON.parse(body.toString('utf8'));
              usageRecord.selectedModelName = parsed.model ?? model;
              usageRecord.tokensInput = parsed.usage?.input_tokens ?? null;
            } catch (error) {
              logger.warn(`Spotlight response for ${requestId} is not JSON`, error);
            }
            const cost = response.headers.get('stencil-cost-usd');
            if (cost !== null) {
              applyProviderReportedCost(usageRecord, { request_cost_usd: Number(cost) });
            }
          } else {
            usageRecord.responseStatus = 'error';
            void usageStorage.saveError(
              requestId,
              new Error(`Stencil spotlight returned ${response.status}: ${body.toString('utf8')}`),
              { apiType: 'spotlight', statusCode: response.status }
            );
          }
          void usageStorage.saveRequest(usageRecord as UsageRecord);

          if (response.ok && quotaEnforcer) {
            await recordQuotaUsage(
              keyName,
              providerId,
              model,
              { tokensInput: usageRecord.tokensInput, costTotal: usageRecord.costTotal },
              quotaEnforcer
            );
          }

          return relay(reply, response, body);
        } catch (error) {
          const failure = classifyFailure(error, signal);
          usageRecord.responseStatus = signal.aborted ? 'cancelled' : 'error';
          usageRecord.durationMs = Date.now() - startTime;
          void usageStorage.saveRequest(usageRecord as UsageRecord);
          if (!signal.aborted) {
            void usageStorage.saveError(requestId, error as Error, {
              apiType: 'spotlight',
              statusCode: failure.status,
              code: failure.code,
            });
            logger.error('Error processing spotlight request', error);
          }
          return fail(reply, failure.status, failure.code, failure.message);
        } finally {
          disconnect.cleanup();
        }
      }
    );
  });
}
