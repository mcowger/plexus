import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import Fastify, { type FastifyInstance } from 'fastify';

import { asFetch } from '../../../../test/test-utils';
import type { ProviderConfig } from '../../../config';
import { ConfigService } from '../../../services/configuration/config-service';
import * as providerModelDiscovery from '../../../services/providers/provider-model-discovery';
import { registerProviderRoutes } from '../providers';

describe('management provider routes', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    fastify = Fastify();
    await registerProviderRoutes(fastify);
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('does not expose an upstream unauthorized response as a management auth failure', async () => {
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error' } }), {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'Content-Type': 'application/json' },
          })
      )
    );

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/providers/fetch-models',
      payload: {
        url: 'https://api.anthropic.com/v1/models',
        apiKey: 'sk-ant-test',
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        message: 'Provider returned 401: Unauthorized',
        type: 'provider_error',
        code: 401,
      },
    });
  });

  it('fetches models for a configured provider using its stored credentials', async () => {
    const provider: ProviderConfig = {
      api_base_url: 'https://api.example.com/v1/chat/completions',
      api_key: 'sk-stored-secret',
      disable_cooldown: false,
      stall_cooldown: false,
      allow_100_percent_utilization: false,
      estimateTokens: false,
      useClaudeMasking: false,
    };

    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getRepository: () => ({
        getProvider: mock(async (id: string) => (id === 'wokey' ? provider : null)),
      }),
    } as any);

    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => Response.json({ data: [{ id: 'wokey-model-1' }] }))
    );

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/providers/fetch-models',
      payload: { provider: 'wokey' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: [{ id: 'wokey-model-1' }] });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/v1/models',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer sk-stored-secret',
        },
      })
    );
  });

  it('fetches models for a configured OAuth provider via discoverProviderModels', async () => {
    const oauthProvider: ProviderConfig = {
      api_base_url: '',
      oauth_provider: 'anthropic',
      disable_cooldown: false,
      stall_cooldown: false,
      allow_100_percent_utilization: false,
      estimateTokens: false,
      useClaudeMasking: false,
    };

    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getRepository: () => ({
        getProvider: mock(async () => oauthProvider),
      }),
    } as any);

    const discoverSpy = spyOn(providerModelDiscovery, 'discoverProviderModels').mockResolvedValue([
      { id: 'claude-sonnet-4' },
    ]);

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/providers/fetch-models',
      payload: { provider: 'claude-oauth' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: [{ id: 'claude-sonnet-4' }] });
    expect(discoverSpy).toHaveBeenCalledWith(oauthProvider);
  });

  it('returns 404 when fetching models for an unknown provider', async () => {
    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getRepository: () => ({
        getProvider: mock(async () => null),
      }),
    } as any);

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/providers/fetch-models',
      payload: { provider: 'does-not-exist' },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: {
        type: 'not_found',
        code: 404,
      },
    });
  });

  it('returns 400 ssrf_blocked when a configured provider resolves to a blocked URL', async () => {
    const localProvider: ProviderConfig = {
      api_base_url: 'http://localhost:11434/v1/chat/completions',
      api_key: 'sk-local',
      disable_cooldown: false,
      stall_cooldown: false,
      allow_100_percent_utilization: false,
      estimateTokens: false,
      useClaudeMasking: false,
    };

    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getRepository: () => ({
        getProvider: mock(async () => localProvider),
      }),
    } as any);

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/providers/fetch-models',
      payload: { provider: 'local-llm' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        type: 'ssrf_blocked',
        code: 400,
      },
    });
  });
});
