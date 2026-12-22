import { afterEach, beforeEach, describe, expect, it, mock, spyOn, test } from 'bun:test';

import Fastify, { FastifyInstance } from 'fastify';

import {
  getConfig,
  ModelConfigSchema,
  ProviderConfigSchema,
  setConfigForTesting,
} from '../../../config';
import { Dispatcher } from '../../../services/dispatch/dispatcher';
import { UsageStorageService } from '../../../services/observability/usage-storage';
import { ProbeService } from '../../../services/probes/probe-service';
import { type QuotaCheckSnapshot, QuotaEnforcer } from '../../../services/quota/quota-enforcer';
import { BackgroundExplorer } from '../../../services/routing/background-explorer';
import { ConcurrencyTracker } from '../../../services/runtime/concurrency-tracker';
import { registerManagementRoutes } from '../../management';

const TEST_CONFIG = {
  providers: {},
  models: {},
  keys: {
    'test-key': { secret: 'sk-test-secret', comment: 'Test Key' },
  },
  failover: {
    enabled: false,
    retryableStatusCodes: [429, 500, 502, 503, 504],
    retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
  },
  quotas: [],
};

function makeMockDeps() {
  const mockUsageStorage = {
    saveRequest: mock(),
    saveError: mock(),
    updatePerformanceMetrics: mock(),
    emitStartedAsync: mock(),
    emitUpdatedAsync: mock(),
  } as unknown as UsageStorageService;

  const mockDispatcher = {
    dispatch: mock(async () => ({
      id: 'test-id',
      model: 'test-model',
      created: Date.now(),
      content: 'acknowledged',
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        reasoning_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
      },
      plexus: {
        provider: 'test-provider',
        model: 'test-model',
        apiType: 'chat',
        canonicalModel: 'test-model',
        attemptCount: 1,
      },
    })),
    dispatchDecisions: mock(async () => ({
      model: 'jev',
      answers: { is_bug: { type: 'noul', noul: 0.96 } },
      usage: { input_tokens: 12, output_tokens: 3 },
      plexus: { provider: 'typesafe', model: 'jev', apiType: 'decisions' },
    })),
    dispatchEmbeddings: mock(async () => ({
      object: 'list',
      data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 8, total_tokens: 8 },
      plexus: {
        provider: 'openai',
        model: 'text-embedding-3-small',
        apiType: 'embeddings',
        canonicalModel: 'embeddings-small',
        attemptCount: 1,
      },
    })),
    dispatchImageGenerations: mock(async () => ({
      created: Date.now(),
      data: [{ url: 'https://example.com/image.png' }],
      plexus: {
        provider: 'openai',
        model: 'dall-e-3',
        apiType: 'images',
        canonicalModel: 'dall-e-3',
        attemptCount: 1,
      },
    })),
    dispatchSpeech: mock(async () => ({
      content: Buffer.from('audio-data'),
      plexus: {
        provider: 'openai',
        model: 'tts-1',
        apiType: 'speech',
        canonicalModel: 'tts-1',
        attemptCount: 1,
      },
    })),
  } as unknown as Dispatcher;

  return { mockUsageStorage, mockDispatcher };
}

describe('POST /v0/management/test', () => {
  let fastify: FastifyInstance;
  let mockUsageStorage: UsageStorageService;
  let mockDispatcher: Dispatcher;
  let probeService: ProbeService;
  let quotaEnforcer: QuotaEnforcer;

  const originalAdminKey = process.env.ADMIN_KEY;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'test-admin-key';
    setConfigForTesting(TEST_CONFIG);
    fastify = Fastify();
    const deps = makeMockDeps();
    mockUsageStorage = deps.mockUsageStorage;
    mockDispatcher = deps.mockDispatcher;
    probeService = new ProbeService(mockDispatcher, mockUsageStorage);
    quotaEnforcer = new QuotaEnforcer();
    await registerManagementRoutes(
      fastify,
      mockUsageStorage,
      mockDispatcher,
      probeService,
      undefined,
      undefined,
      quotaEnforcer
    );
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
    if (originalAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = originalAdminKey;
  });

  describe('POST /v0/management/test-route', () => {
    const preview = (keyName: string, slug = 'writer', adminKey = 'test-admin-key') =>
      fastify.inject({
        method: 'POST',
        url: '/v0/management/test-route',
        headers: { 'x-admin-key': adminKey },
        payload: { slug, keyName },
      });
    const primary = { provider: 'primary', model: 'one' };
    const backup = { provider: 'backup', model: 'two' };

    beforeEach(() => {
      BackgroundExplorer.resetForTesting();
      spyOn(BackgroundExplorer.initialize(probeService), 'maybeTrigger');
      ConcurrencyTracker.resetForTesting();
      const provider = ProviderConfigSchema.parse({
        api_base_url: 'https://example.org/v1',
        api_key: 'private',
        maxConcurrency: 1,
      });
      setConfigForTesting({
        ...TEST_CONFIG,
        failover: { ...TEST_CONFIG.failover, enabled: true },
        providers: { primary: provider, backup: provider },
        models: {
          writer: ModelConfigSchema.parse({ selector: 'in_order', targets: [primary, backup] }),
        },
        keys: {
          ...TEST_CONFIG.keys,
          restricted: {
            secret: 'restricted-secret',
            excludedProviders: ['primary'],
            allowedModels: ['writer'],
          },
          denied: { secret: 'denied-secret', excludedModels: ['writer'] },
          expired: { secret: 'expired-secret', expiresAt: 1 },
        },
      });
    });
    afterEach(() => {
      BackgroundExplorer.resetForTesting();
      ConcurrencyTracker.resetForTesting();
      setConfigForTesting(TEST_CONFIG);
    });

    it('checks both policies by provider ID even with identical credentials', async () => {
      const config = getConfig();
      config.providers.backup = { ...config.providers.primary!, allowedKeys: ['restricted'] };
      expect((await preview('test-key')).json().candidates).toEqual([primary]);
      expect((await preview('restricted')).json().candidates).toEqual([backup]);
      expect((await preview('test-key', 'direct/backup/two')).statusCode).toBe(403);
      config.keys.restricted!.disabledAt = 1;
      expect((await preview('restricted')).statusCode).toBe(403);
      expect((await preview('test-key')).json().candidates).toEqual([primary]);
      delete config.keys.restricted;
      expect((await preview('test-key')).json().candidates).toEqual([primary]);
    });

    it('returns only public targets and follows current capacity without dispatching', async () => {
      expect((await preview('test-key')).json()).toEqual({
        slug: 'writer',
        keyName: 'test-key',
        apiType: 'chat',
        selected: primary,
        candidates: [primary, backup],
      });
      const tracker = ConcurrencyTracker.getInstance();
      expect(tracker.acquire('primary', 'one')).toBe(true);
      expect((await preview('test-key')).json().selected).toEqual(backup);
      expect(tracker.acquire('backup', 'two')).toBe(true);
      expect((await preview('test-key')).statusCode).toBe(503);
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
      expect(BackgroundExplorer.getInstance()!.maybeTrigger).not.toHaveBeenCalled();
    });

    it('does not skip an incompatible first chat target unless failover is enabled', async () => {
      const config = {
        ...TEST_CONFIG,
        providers: {
          primary: ProviderConfigSchema.parse({
            api_base_url: { 'openai-videos': 'https://example.org/v1/videos' },
            api_key: 'private',
          }),
          backup: ProviderConfigSchema.parse({
            api_base_url: 'https://example.org/v1',
            api_key: 'private',
          }),
        },
        models: {
          writer: ModelConfigSchema.parse({ selector: 'in_order', targets: [primary, backup] }),
          movie: ModelConfigSchema.parse({ selector: 'in_order', targets: [backup, primary] }),
        },
      };
      setConfigForTesting({ ...config, failover: { ...config.failover, enabled: false } });
      const chat = await preview('test-key');
      expect(chat.statusCode).toBe(503);
      expect(chat.json().error).toBe('No compatible target available');

      // Video routing removes chat-only targets before applying the failover limit.
      const video = await fastify.inject({
        method: 'POST',
        url: '/v0/management/test-route',
        headers: { 'x-admin-key': 'test-admin-key' },
        payload: { slug: 'movie', keyName: 'test-key', apiType: 'videos' },
      });
      expect(video.json().selected).toEqual(primary);

      setConfigForTesting({ ...config, failover: { ...config.failover, enabled: true } });
      expect((await preview('test-key')).json().selected).toEqual(backup);
    });

    it('honors key restrictions on tiered aliases and rejects unauthorized previews', async () => {
      expect((await preview('restricted', 'writer@fast')).json().candidates).toEqual([backup]);
      expect((await preview('denied')).statusCode).toBe(403);
      expect((await preview('expired')).statusCode).toBe(403);
      expect((await preview('missing')).statusCode).toBe(404);
      expect((await preview('test-key', 'missing')).statusCode).toBe(404);
      expect((await preview('test-key', ' ')).statusCode).toBe(400);
      expect((await preview('test-key', 'writer', 'sk-test-secret')).statusCode).toBe(403);
    });

    it('removes quota-blocked targets and reports exhausted global quotas', async () => {
      const blocked: QuotaCheckSnapshot = {
        quotaName: 'daily',
        limitType: 'requests',
        limit: 1,
        currentUsage: 1,
        remaining: 0,
        allowed: false,
        resetsAtMs: Date.now() + 60000,
        scope: { allowedProviders: ['primary'] },
        global: false,
        shared: false,
        source: 'assigned',
      };
      const global = { ...blocked, global: true, scope: {} };
      spyOn(quotaEnforcer, 'loadQuotaContext')
        .mockResolvedValueOnce({ keyName: 'test-key', checks: [blocked], blockedGlobal: null })
        .mockResolvedValueOnce({ keyName: 'test-key', checks: [global], blockedGlobal: global });
      expect((await preview('test-key')).json().candidates).toEqual([backup]);
      expect((await preview('test-key')).statusCode).toBe(429);
    });
  });
  it('requires admin key authentication', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('rejects incorrect admin key', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'wrong-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('tests an alias through normal routing when provider is omitted', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { model: 'my-alias', apiType: 'messages' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      success: true,
      apiType: 'messages',
      mode: 'alias',
      target: 'my-alias',
    });
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'my-alias', incomingApiType: 'messages' })
    );
  });

  it('reports direct mode and target when provider is supplied', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: ' openai ', model: ' gpt-4 ' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: 'direct', target: 'direct/openai/gpt-4' });
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'direct/openai/gpt-4' })
    );
  });

  it('returns 400 when provider is present but blank', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: '   ', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('provider');
  });

  it('returns 400 when model is blank after trimming', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: '   ' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('model');
  });

  it('returns 400 when provider contains a slash', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'org/wokey', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('must not contain');
  });

  it('returns 400 when apiType is not a string', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4', apiType: 123 },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('apiType');
  });

  it('trims and lowercases apiType', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4', apiType: ' MESSAGES ' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ apiType: 'messages' });
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ incomingApiType: 'messages' })
    );
  });

  it('reports direct mode for a direct/-prefixed model without provider', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { model: 'direct/openai/gpt-4' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: 'direct', target: 'direct/openai/gpt-4' });
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'direct/openai/gpt-4' })
    );
  });

  it('returns 400 when model is missing', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('model');
  });

  it('returns 400 for invalid apiType', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4', apiType: 'invalid' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('Invalid API type');
  });

  it('returns 400 for transcriptions apiType (not supported in test endpoint)', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'whisper-1', apiType: 'transcriptions' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/transcriptions/i);
  });

  it('accepts decisions tests and returns answers rather than chat content', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'typesafe', model: 'jev', apiType: 'decisions' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      success: true,
      apiType: 'decisions',
      response: JSON.stringify({ is_bug: { type: 'noul', noul: 0.96 } }),
    });
    expect(mockDispatcher.dispatchDecisions).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'direct/typesafe/jev',
        incomingApiType: 'decisions',
      })
    );
    expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('emits started event when a test request begins', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(mockUsageStorage.emitStartedAsync).toHaveBeenCalled();
    const startedCall = (mockUsageStorage.emitStartedAsync as any).mock.calls[0][0];
    expect(startedCall.requestId).toBeDefined();
    expect(startedCall.isStreamed).toBe(false);
  });

  it('saves a usage record on successful chat test', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);

    expect(mockUsageStorage.saveRequest).toHaveBeenCalled();
    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.incomingApiType).toBe('chat');
    expect(saveCall.incomingModelAlias).toBe('direct/openai/gpt-4');
    expect(saveCall.responseStatus).toBe('success');
    expect(saveCall.provider).toBe('test-provider');
    expect(saveCall.selectedModelName).toBe('test-model');
    expect(saveCall.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('captures token usage in the saved record', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.tokensInput).toBe(10);
    expect(saveCall.tokensOutput).toBe(5);
  });

  it('emits updated event with routing details on success', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(mockUsageStorage.emitUpdatedAsync).toHaveBeenCalled();
    const updatedCall = (mockUsageStorage.emitUpdatedAsync as any).mock.calls[0][0];
    expect(updatedCall.provider).toBe('test-provider');
    expect(updatedCall.selectedModelName).toBe('test-model');
    expect(updatedCall.canonicalModelName).toBe('test-model');
  });

  it('saves error usage record when dispatch fails', async () => {
    (mockDispatcher.dispatch as any).mockRejectedValueOnce(new Error('Provider unavailable'));

    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('Provider unavailable');

    expect(mockUsageStorage.saveRequest).toHaveBeenCalled();
    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.responseStatus).toBe('error');

    expect(mockUsageStorage.saveError).toHaveBeenCalled();
  });

  it('saves error record with routing context when available', async () => {
    const routingError = new Error('All retries failed');
    (routingError as any).routingContext = {
      attemptCount: 3,
      retryHistory: ['openai', 'anthropic'],
    };
    (mockDispatcher.dispatch as any).mockRejectedValueOnce(routingError);

    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.attemptCount).toBe(3);
    expect(saveCall.retryHistory).toEqual(['openai', 'anthropic']);
  });

  it('handles embeddings apiType with usage tracking', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'text-embedding-3-small', apiType: 'embeddings' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().success).toBe(true);

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.incomingApiType).toBe('embeddings');
    expect(saveCall.responseStatus).toBe('success');
  });

  it('handles images apiType with usage tracking', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'dall-e-3', apiType: 'images' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.incomingApiType).toBe('images');
    expect(saveCall.responseStatus).toBe('success');
  });

  it('handles speech apiType with usage tracking', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'tts-1', apiType: 'speech' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.incomingApiType).toBe('speech');
    expect(saveCall.responseStatus).toBe('success');
  });

  it('defaults to chat apiType when not specified', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    const body = res.json();
    expect(body.apiType).toBe('chat');
  });

  it('records sourceIp in the started event', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    // The usageRecord object is mutated in-place, so check the saved record
    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.sourceIp).toBeDefined();
  });

  it('records isStreamed as false in the usage record', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.isStreamed).toBe(false);
  });

  it('calculateCosts is called for successful requests', async () => {
    (mockDispatcher.dispatch as any).mockImplementationOnce(async () => ({
      id: 'test-id',
      model: 'test-model',
      created: Date.now(),
      content: 'acknowledged',
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        reasoning_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
      },
      plexus: {
        provider: 'openai',
        model: 'gpt-4',
        apiType: 'chat',
        canonicalModel: 'gpt-4',
        attemptCount: 1,
        pricing: { source: 'simple', input: 0.03, output: 0.06 },
      },
    }));

    await fastify.inject({
      method: 'POST',
      url: '/v0/management/test',
      headers: { 'x-admin-key': 'test-admin-key' },
      payload: { provider: 'openai', model: 'gpt-4' },
    });

    const saveCall = (mockUsageStorage.saveRequest as any).mock.calls[0][0];
    expect(saveCall.costTotal).toBeDefined();
    expect(saveCall.costTotal).toBeGreaterThan(0);
  });
});
