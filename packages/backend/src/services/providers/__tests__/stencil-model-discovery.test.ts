import { beforeEach, describe, expect, it, type Mock } from 'bun:test';

/** Live Stencil model discovery (`GET https://cloud.stencil.so/v1/models`). */
import Fastify from 'fastify';

import { registerSpy } from '../../../../test/test-utils';
import type { ProviderConfig } from '../../../config';
import { registerOAuthRoutes } from '../../../routes/management/oauth';
import { OAuthAuthManager } from '../../oauth/oauth-auth-manager';
import type { OAuthLoginSessionManager } from '../../oauth/oauth-login-session';
import { STENCIL_JUDGE_MODELS } from '../../oauth/stencil';
import { discoverProviderModelIds, discoverProviderModels } from '../provider-model-discovery';

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Name of ${id}`,
  available: true,
  capabilities: ['streaming', 'vision'],
  contextWindow: 200_000,
  poolTier: 'free',
  listPrice: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  ...extra,
});

const provider = {
  api_base_url: 'oauth://',
  oauth_provider: 'stencil',
  oauth_account: 'work',
} as unknown as ProviderConfig;

describe('Stencil model discovery', () => {
  let rows: unknown[];
  let fetchSpy: Mock<(...args: any[]) => any>;
  let getApiKey: Mock<(...args: any[]) => any>;

  beforeEach(() => {
    rows = [];
    getApiKey = registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue(
      'access-token'
    );
    fetchSpy = registerSpy(globalThis, 'fetch').mockImplementation((async () =>
      Response.json({ data: rows })) as unknown as typeof fetch);
  });

  it('authenticates with the account token', async () => {
    await discoverProviderModels(provider);

    expect(getApiKey).toHaveBeenCalledWith('stencil', 'work');
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.stencil.so/v1/models');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer access-token',
      'X-Stencil-Client': 'plexus',
    });
  });

  it('maps rows onto their wire protocol and drops unusable ones', async () => {
    rows = [
      row('openai/gpt'),
      row('anthropic/claude'),
      row('google/gemini'),
      row('openai/off', { available: false, poolTier: 'premium' }),
      row('openai/batch', { capabilities: ['vision'], poolTier: 'premium' }),
    ];

    const models = await discoverProviderModels(provider);

    expect(models.map((m) => [m.id, m.access_via])).toEqual([
      ['openai/gpt', ['responses']],
      ['anthropic/claude', ['messages']],
      ['google/gemini', ['chat']],
    ]);
    expect(models[0]).toMatchObject({
      name: 'Name of openai/gpt',
      context_length: 200_000,
      pricing: {
        prompt: '3',
        completion: '15',
        input_cache_read: '0.3',
        input_cache_write: '3.75',
      },
    });
  });

  it('seeds decision judges only when a usable model is non-free', async () => {
    rows = [row('openai/gpt', { poolTier: 'premium' })];

    const models = await discoverProviderModels(provider);

    const judges = models.filter((m) => m.type === 'decisions');
    expect(judges.map((m) => m.id)).toEqual([...STENCIL_JUDGE_MODELS]);
    expect(judges.every((m) => m.access_via?.join() === 'systemone')).toBe(true);

    rows = [row('openai/gpt')];
    expect((await discoverProviderModels(provider)).map((m) => m.id)).toEqual(['openai/gpt']);
  });

  it('keeps judges out of the bare-id list autosync consumes', async () => {
    rows = [row('openai/gpt', { poolTier: 'premium' })];

    expect(await discoverProviderModelIds(provider)).toEqual(['openai/gpt']);
  });

  it('serves the live list from the management Fetch Models route', async () => {
    rows = [row('anthropic/claude')];
    const fastify = Fastify();
    await registerOAuthRoutes(fastify, {} as OAuthLoginSessionManager);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=stencil&accountId=work',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'stencil-backend',
      data: [{ id: 'anthropic/claude', access_via: ['messages'] }],
    });

    fetchSpy.mockImplementation(
      (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch
    );
    const failed = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=stencil&accountId=work',
    });
    expect(failed.statusCode).toBe(400);
    expect(failed.json().error).toContain('401');
  });
});
