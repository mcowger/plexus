import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';

import Fastify, { FastifyInstance } from 'fastify';

import { setConfigForTesting } from '../../../config';
import { Dispatcher } from '../../../services/dispatch/dispatcher';
import { OAuthAuthManager } from '../../../services/oauth/oauth-auth-manager';
import { UsageStorageService } from '../../../services/observability/usage-storage';
import { VideoJobStorageService } from '../../../services/videos/video-job-storage';
import { registerInferenceRoutes } from '../index';

const stencil = { oauth_provider: 'stencil', oauth_account: 'me', models: {} };

function configure(providers: Record<string, unknown> = { pass: stencil }) {
  setConfigForTesting({
    providers,
    models: {},
    keys: {
      open: { secret: 'sk-open' },
      restricted: { secret: 'sk-restricted', excludedProviders: ['pass'] },
      noWhiskers: { secret: 'sk-no-whiskers', excludedModels: ['whiskers-latest'] },
    },
    quotas: [],
  } as any);
}

const auth = { authorization: 'Bearer sk-open' };

describe('/v1/spotlight', () => {
  let fastify: FastifyInstance;
  let usage: { saveRequest: ReturnType<typeof mock> };
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  let tokenSpy: ReturnType<typeof spyOn<OAuthAuthManager, 'getApiKey'>>;

  const upstream = (response: Response) =>
    fetchSpy.mockImplementation((async () => response) as unknown as typeof fetch);

  beforeEach(async () => {
    configure();
    fetchSpy = spyOn(globalThis, 'fetch');
    tokenSpy = spyOn(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue('tok');
    usage = {
      saveRequest: mock(),
      saveError: mock(),
      emitStartedAsync: mock(),
      emitUpdatedAsync: mock(),
    } as any;
    fastify = Fastify();
    await registerInferenceRoutes(
      fastify,
      {} as Dispatcher,
      usage as unknown as UsageStorageService,
      new VideoJobStorageService()
    );
    await fastify.ready();
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    tokenSpy.mockRestore();
    await fastify.close();
  });

  const post = (headers: Record<string, string> = {}, payload: Buffer | string = '{}') =>
    fastify.inject({
      method: 'POST',
      url: '/v1/spotlight',
      headers: { ...auth, 'content-type': 'application/json', ...headers },
      payload,
    });

  it('relays the access check without recording usage', async () => {
    upstream(new Response(null, { status: 204 }));
    const response = await fastify.inject({ method: 'GET', url: '/v1/spotlight', headers: auth });
    expect(response.statusCode).toBe(204);
    expect(usage.saveRequest).not.toHaveBeenCalled();
  });

  it('forwards compressed bytes verbatim and records usage and cost', async () => {
    upstream(
      Response.json(
        { answers: [], model: 'whiskers-1.0.0', usage: { input_tokens: 42 } },
        {
          headers: {
            'stencil-billed-to': 'team',
            'stencil-cost-usd': '0.00012',
            'x-request-id': 'up-1',
          },
        }
      )
    );
    const bytes = gzipSync(JSON.stringify({ model: 'whiskers-latest', items: ['a'] }));

    const response = await post({ 'content-encoding': 'gzip', 'x-session-id': 's1' }, bytes);

    expect(response.statusCode).toBe(200);
    expect(response.headers['stencil-billed-to']).toBe('team');
    expect(response.headers['x-request-id']).not.toBe('up-1');
    const [url, init] = fetchSpy.mock.calls[0] as [string, any];
    expect(url).toBe('https://cloud.stencil.so/v1/spotlight');
    expect(Buffer.from(init.body).equals(bytes)).toBe(true);
    expect(init.headers['content-encoding']).toBe('gzip');
    expect(init.headers['X-Session-ID']).toBe('s1');
    expect(tokenSpy).toHaveBeenCalledWith('stencil', 'me');
    expect(usage.saveRequest.mock.calls[0]![0]).toMatchObject({
      provider: 'pass',
      selectedModelName: 'whiskers-1.0.0',
      finalAttemptProvider: 'pass',
      finalAttemptModel: 'whiskers-latest',
      tokensInput: 42,
      costTotal: 0.00012,
      responseStatus: 'success',
    });
  });

  it('applies key model lists to the model inside a compressed body', async () => {
    const response = await post(
      { authorization: 'Bearer sk-no-whiskers', 'content-encoding': 'zstd' },
      zstdCompressSync(JSON.stringify({ model: 'whiskers-latest' }))
    );
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe('access_denied');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a body whose model cannot be read', async () => {
    const response = await post({ 'content-encoding': 'gzip' }, Buffer.from([0x1f, 0x8b, 0x00]));
    expect(response.statusCode).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects other encodings without calling upstream', async () => {
    const response = await post({ 'content-encoding': 'br' });
    expect(response.statusCode).toBe(415);
    expect(response.json().error).toBe('unsupported_media_type');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('relays upstream errors', async () => {
    const body = { error: 'insufficient_credits', message: 'top up' };
    upstream(Response.json(body, { status: 402, headers: { 'retry-after': '30' } }));
    const response = await post();
    expect(response.statusCode).toBe(402);
    expect(response.json()).toEqual(body);
    expect(response.headers['retry-after']).toBe('30');
    expect(usage.saveRequest.mock.calls[0]![0].responseStatus).toBe('error');
  });

  it('returns 404 without an enabled stencil provider', async () => {
    configure({ pass: { ...stencil, enabled: false } });
    const response = await post();
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe('provider_not_found');
  });

  it('returns 403 when the key may not use the provider', async () => {
    const response = await post({ authorization: 'Bearer sk-restricted' });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe('access_denied');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
