import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import Fastify, { type FastifyInstance } from 'fastify';

import { ConfigService } from '../../../services/configuration/config-service';
import '../../../services/quota/checkers/claude-code-checker';
import { registerConfigRoutes } from '../config';

const state = (() => {
  const providers = new Map<string, Record<string, unknown>>();
  return {
    providers,
    getProvider: mock(async (slug: string) => providers.get(slug) ?? null),
    saveProvider: mock(async (slug: string, provider: Record<string, unknown>) => {
      providers.set(slug, provider);
    }),
  };
})();

beforeEach(() => {
  spyOn(ConfigService, 'getInstance').mockImplementation((() => ({
    getRepository: () => ({ getProvider: state.getProvider }),
    saveProvider: state.saveProvider,
  })) as any);
});

const baseOAuthProvider = {
  api_base_url: 'oauth://',
  oauth_provider: 'anthropic',
  enabled: true,
  disable_cooldown: false,
  quota_checker: {
    type: 'claude-code',
    enabled: true,
    intervalMinutes: 30,
  },
};

const populatedStaticProvider = {
  api_base_url: { chat: 'https://api.example.test/v1' },
  api_key: 'sk-test',
  enabled: true,
  disable_cooldown: false,
  cache_key_injection: 'prompt_cache_key',
  discount: 0.2,
  timeoutMs: 45000,
  maxConcurrency: 4,
  stallTtfbMs: 15000,
  stallTtfbBytes: 256,
  stallMinBps: 500,
  stallWindowMs: 10000,
  stallGracePeriodMs: 5000,
  raw_passthrough: {
    enabled: true,
    base_url: 'https://api.example.test/raw',
    auth: 'bearer',
  },
};

describe('provider PATCH field clearing', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    state.providers.clear();
    fastify = Fastify();
    await registerConfigRoutes(fastify);
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('creates, updates, and clears key restrictions without losing missing key names', async () => {
    const url = '/v0/management/providers/restricted';
    const names = ['active-key', 'deleted-key'];
    const put = await fastify.inject({
      method: 'PUT',
      url,
      payload: { ...populatedStaticProvider, allowedKeys: names },
    });
    expect(put.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toEqual(names);
    const patchName = await fastify.inject({
      method: 'PATCH',
      url,
      payload: { display_name: 'Updated' },
    });
    expect(patchName.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toEqual(names);
    const deny = await fastify.inject({ method: 'PATCH', url, payload: { allowedKeys: [] } });
    expect(deny.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toEqual([]);
    const invalid = await fastify.inject({ method: 'PATCH', url, payload: { allowedKeys: [42] } });
    expect(invalid.statusCode).toBe(400);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toEqual([]);
    const clear = await fastify.inject({ method: 'PATCH', url, payload: { allowedKeys: null } });
    expect(clear.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toBeUndefined();
    const deepSet = await fastify.inject({
      method: 'PATCH',
      url: `${url}?merge=deep`,
      payload: { allowedKeys: names },
    });
    expect(deepSet.statusCode).toBe(200);
    const deepClear = await fastify.inject({
      method: 'PATCH',
      url: `${url}?merge=deep`,
      payload: { allowedKeys: null },
    });
    expect(deepClear.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().allowedKeys).toBeUndefined();
  });

  it('preserves omitted quota_checker, clears it with null, and preserves provider and cooldowns', async () => {
    const url = '/v0/management/providers/claude-oauth';
    const put = await fastify.inject({
      method: 'PUT',
      url,
      payload: baseOAuthProvider,
    });
    expect(put.statusCode).toBe(200);

    const patchOther = await fastify.inject({
      method: 'PATCH',
      url,
      payload: { display_name: 'Claude OAuth' },
    });
    expect(patchOther.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json()).toMatchObject({
      display_name: 'Claude OAuth',
      quota_checker: {
        type: 'claude-code',
        enabled: true,
        intervalMinutes: 30,
      },
    });

    const clear = await fastify.inject({
      method: 'PATCH',
      url,
      payload: { quota_checker: null },
    });
    expect(clear.statusCode).toBe(200);
    const cleared = (await fastify.inject({ method: 'GET', url })).json();
    expect(cleared.quota_checker).toBeUndefined();
    expect(cleared.enabled).toBe(true);
    expect(cleared.disable_cooldown).toBe(false);
    expect(cleared.oauth_provider).toBe('anthropic');
    expect(cleared.api_base_url).toBe('oauth://');

    const reenable = await fastify.inject({
      method: 'PATCH',
      url,
      payload: {
        quota_checker: {
          type: 'claude-code',
          enabled: true,
          intervalMinutes: 15,
        },
      },
    });
    expect(reenable.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json()).toMatchObject({
      quota_checker: {
        type: 'claude-code',
        enabled: true,
        intervalMinutes: 15,
      },
    });

    const deepClear = await fastify.inject({
      method: 'PATCH',
      url: `${url}?merge=deep`,
      payload: { quota_checker: null },
    });
    expect(deepClear.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json().quota_checker).toBeUndefined();
  });

  it('preserves omitted optional provider fields and clears any top-level field sent as null', async () => {
    const url = '/v0/management/providers/static-full';
    const put = await fastify.inject({
      method: 'PUT',
      url,
      payload: populatedStaticProvider,
    });
    expect(put.statusCode).toBe(200);

    const patchName = await fastify.inject({
      method: 'PATCH',
      url,
      payload: { display_name: 'Updated' },
    });
    expect(patchName.statusCode).toBe(200);
    expect((await fastify.inject({ method: 'GET', url })).json()).toMatchObject({
      display_name: 'Updated',
      cache_key_injection: 'prompt_cache_key',
      discount: 0.2,
      timeoutMs: 45000,
      maxConcurrency: 4,
      stallTtfbMs: 15000,
      stallTtfbBytes: 256,
      stallMinBps: 500,
      stallWindowMs: 10000,
      stallGracePeriodMs: 5000,
      raw_passthrough: {
        enabled: true,
        base_url: 'https://api.example.test/raw',
        auth: 'bearer',
      },
    });

    const clearAll = await fastify.inject({
      method: 'PATCH',
      url,
      payload: {
        cache_key_injection: null,
        discount: null,
        timeoutMs: null,
        maxConcurrency: null,
        stallTtfbMs: null,
        stallTtfbBytes: null,
        stallMinBps: null,
        stallWindowMs: null,
        stallGracePeriodMs: null,
        raw_passthrough: null,
      },
    });
    expect(clearAll.statusCode).toBe(200);

    const stored = (await fastify.inject({ method: 'GET', url })).json();
    expect(stored.cache_key_injection).toBeUndefined();
    expect(stored.discount).toBeUndefined();
    expect(stored.timeoutMs).toBeUndefined();
    expect(stored.maxConcurrency).toBeUndefined();
    expect(stored.stallTtfbMs).toBeUndefined();
    expect(stored.stallTtfbBytes).toBeUndefined();
    expect(stored.stallMinBps).toBeUndefined();
    expect(stored.stallWindowMs).toBeUndefined();
    expect(stored.stallGracePeriodMs).toBeUndefined();
    expect(stored.raw_passthrough).toBeUndefined();
    expect(stored.api_base_url).toEqual({ chat: 'https://api.example.test/v1' });
    expect(stored.api_key).toBe('sk-test');
    expect(stored.enabled).toBe(true);
    expect(stored.disable_cooldown).toBe(false);
  });

  it('clears oauth_provider when switching an existing OAuth provider to URL mode', async () => {
    const url = '/v0/management/providers/switchable';
    const put = await fastify.inject({
      method: 'PUT',
      url,
      payload: baseOAuthProvider,
    });
    expect(put.statusCode).toBe(200);

    const switchToUrl = await fastify.inject({
      method: 'PATCH',
      url,
      payload: {
        api_base_url: { chat: 'https://api.example.test/v1' },
        api_key: 'sk-static',
        oauth_provider: null,
      },
    });
    expect(switchToUrl.statusCode).toBe(200);

    const stored = (await fastify.inject({ method: 'GET', url })).json();
    expect(stored.oauth_provider).toBeUndefined();
    expect(stored.api_base_url).toEqual({ chat: 'https://api.example.test/v1' });
    expect(stored.api_key).toBe('sk-static');
  });

  it('rejects null for required fields with 400 validation error', async () => {
    const url = '/v0/management/providers/required-check';
    await fastify.inject({
      method: 'PUT',
      url,
      payload: populatedStaticProvider,
    });

    const badPatch = await fastify.inject({
      method: 'PATCH',
      url,
      payload: { api_base_url: null },
    });
    expect(badPatch.statusCode).toBe(400);
  });
});
