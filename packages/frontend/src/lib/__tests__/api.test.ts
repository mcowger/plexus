import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';

import { setLocation, useHappyDom } from '../../../test/happydom';
import { api, type Provider } from '../api';

useHappyDom();

describe('provider auto-compat persistence', () => {
  beforeEach(() => {
    localStorage.setItem('plexus_admin_key', 'test-admin-key');
    setLocation('http://localhost/ui/providers');
  });

  afterEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
  });

  it('sends and reloads provider-level auto_compat', async () => {
    const fetchMock = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            test: {
              api_base_url: 'https://api.example.com/v1',
              api_key: 'test-key',
              enabled: true,
              auto_compat: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const provider: Provider = {
      id: 'test',
      name: 'Test',
      type: ['chat'],
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'test-key',
      enabled: true,
      auto_compat: true,
    };

    await api.saveProvider(provider, 'test');

    const saveRequest = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(saveRequest.body as string)).toMatchObject({ auto_compat: true });

    const [reloadedProvider] = await api.getProviders();
    expect(reloadedProvider?.auto_compat).toBe(true);
  });

  it('sends false when disabling provider boolean settings', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider({
      id: 'test',
      name: 'Test',
      type: ['chat'],
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'test-key',
      enabled: true,
      disableCooldown: false,
      stallCooldown: false,
      allow100PercentUtilization: false,
      auto_compat: false,
    });

    const saveRequest = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(saveRequest.body as string)).toMatchObject({
      disable_cooldown: false,
      stall_cooldown: false,
      allow_100_percent_utilization: false,
      auto_compat: false,
    });
  });

  it('patches only enabled when updating provider status', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.updateProviderEnabled('provider/with-slash', false);

    expect(fetchMock).toHaveBeenCalledWith(
      '/v0/management/providers/provider/with-slash',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: false }),
      })
    );
  });
});

describe('provider inference key restrictions', () => {
  beforeEach(() => {
    localStorage.setItem('plexus_admin_key', 'test-admin-key');
    setLocation('http://localhost/ui/providers');
  });

  afterEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
  });

  it('roundtrips key names and distinguishes deny-all from unrestricted', async () => {
    const fetchMock = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            named: { allowedKeys: ['active', 'deleted'] },
            denied: { allowedKeys: [] },
            unrestricted: {},
          }),
          { status: 200 }
        )
      )
      .mockResolvedValue(new Response(null, { status: 200 }));

    const providers = await api.getProviders();
    expect(providers.map((provider) => provider.allowedKeys)).toEqual([
      ['active', 'deleted'],
      [],
      undefined,
    ]);
    for (const provider of providers) await api.saveProvider(provider, provider.id);
    const bodies = fetchMock.mock.calls
      .slice(1)
      .map((call) => JSON.parse((call[1] as RequestInit).body as string));
    expect(bodies.map((body) => body.allowedKeys)).toEqual([['active', 'deleted'], [], null]);
    await api.saveProvider(providers[2]);
    const createBody = JSON.parse((fetchMock.mock.calls[4][1] as RequestInit).body as string);
    expect(createBody).not.toHaveProperty('allowedKeys');
  });
});

describe('provider optional field clearing on save', () => {
  beforeEach(() => {
    localStorage.setItem('plexus_admin_key', 'test-admin-key');
    setLocation('http://localhost/ui/providers');
  });

  afterEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
  });

  it('sends quota_checker: null when saving an existing provider with no checker', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider(
      {
        id: 'claude-oauth',
        name: 'Claude OAuth',
        type: ['oauth'],
        apiBaseUrl: 'oauth://',
        apiKey: '',
        oauthProvider: 'anthropic',
        enabled: true,
        disableCooldown: false,
        quotaChecker: undefined,
      },
      'claude-oauth'
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/v0/management/providers/claude-oauth');
    expect(init.method).toBe('PATCH');
    const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect('quota_checker' in parsedBody).toBe(true);
    expect(parsedBody.quota_checker).toBeNull();
    expect(parsedBody.enabled).toBe(true);
    expect(parsedBody.disable_cooldown).toBe(false);
  });

  it('sends quota_checker: null when saving an existing provider with whitespace-only checker type', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider(
      {
        id: 'claude-oauth',
        name: 'Claude OAuth',
        type: ['oauth'],
        apiBaseUrl: 'oauth://',
        apiKey: '',
        oauthProvider: 'anthropic',
        enabled: true,
        quotaChecker: {
          type: '   ',
          enabled: true,
          intervalMinutes: 30,
        },
      },
      'claude-oauth'
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect('quota_checker' in parsedBody).toBe(true);
    expect(parsedBody.quota_checker).toBeNull();
  });

  it('omits quota_checker on PUT when creating or renaming a provider with no checker', async () => {
    const fetchMock = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        Response.json({ success: true, provider: 'old-claude-oauth' }, { status: 200 })
      );

    const baseProvider: Provider = {
      id: 'new-claude-oauth',
      name: 'New Claude OAuth',
      type: ['oauth'],
      apiBaseUrl: 'oauth://',
      apiKey: '',
      oauthProvider: 'anthropic',
      enabled: true,
      quotaChecker: undefined,
    };

    await api.saveProvider(baseProvider);
    await api.saveProvider(baseProvider, 'old-claude-oauth');

    expect(fetchMock).toHaveBeenCalledTimes(3);

    const [, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(createInit.method).toBe('PUT');
    const createBody = JSON.parse(createInit.body as string) as Record<string, unknown>;
    expect('quota_checker' in createBody).toBe(false);

    const [, renameInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(renameInit.method).toBe('PUT');
    const renameBody = JSON.parse(renameInit.body as string) as Record<string, unknown>;
    expect('quota_checker' in renameBody).toBe(false);
  });

  it('sends configured quota_checker when saving an existing provider with a checker', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider(
      {
        id: 'claude-oauth',
        name: 'Claude OAuth',
        type: ['oauth'],
        apiBaseUrl: 'oauth://',
        apiKey: '',
        oauthProvider: 'anthropic',
        enabled: true,
        quotaChecker: {
          type: 'claude-code',
          enabled: true,
          intervalMinutes: 30,
        },
      },
      'claude-oauth'
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(parsedBody.quota_checker).toEqual({
      type: 'claude-code',
      enabled: true,
      intervalMinutes: 30,
    });
  });

  it('sends explicit null for all unset optional fields on existing-provider PATCH', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider(
      {
        id: 'static-provider',
        name: 'Static Provider',
        type: ['chat'],
        apiBaseUrl: { chat: 'https://api.example.com/v1' },
        apiKey: 'sk-test',
        oauthProvider: '',
        enabled: true,
        cacheKeyInjection: undefined,
        discount: undefined,
        quotaChecker: undefined,
        timeoutMs: undefined,
        maxConcurrency: undefined,
        stallTtfbMs: undefined,
        stallTtfbBytes: undefined,
        stallMinBps: undefined,
        stallWindowMs: undefined,
        stallGracePeriodMs: undefined,
        rawPassthrough: { enabled: false, baseUrl: '', auth: 'bearer' },
        pi_ai_provider: '',
        pi_ai_quirks: undefined,
        responsesExtensions: undefined,
      },
      'static-provider'
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
    const clearedKeys = [
      'oauth_provider',
      'cache_key_injection',
      'discount',
      'quota_checker',
      'timeoutMs',
      'maxConcurrency',
      'stallTtfbMs',
      'stallTtfbBytes',
      'stallMinBps',
      'stallWindowMs',
      'stallGracePeriodMs',
      'raw_passthrough',
      'pi_ai_provider',
      'pi_ai_quirks',
      'responses_extensions',
    ];
    for (const key of clearedKeys) {
      expect(key in parsedBody).toBe(true);
      expect(parsedBody[key]).toBeNull();
    }
  });

  it('preserves numeric 0 values instead of clearing them to null on PATCH', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 })
    );

    await api.saveProvider(
      {
        id: 'zero-values',
        name: 'Zero Values',
        type: ['chat'],
        apiBaseUrl: { chat: 'https://api.example.com/v1' },
        apiKey: 'sk-test',
        enabled: true,
        discount: 0,
        stallGracePeriodMs: 0,
      },
      'zero-values'
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(parsedBody.discount).toBe(0);
    expect(parsedBody.stallGracePeriodMs).toBe(0);
  });

  it('omits unset optional fields on PUT when creating or renaming a provider', async () => {
    const fetchMock = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        Response.json({ success: true, provider: 'old-provider' }, { status: 200 })
      );

    const draft: Provider = {
      id: 'new-provider',
      name: 'New Provider',
      type: ['chat'],
      apiBaseUrl: { chat: 'https://api.example.com/v1' },
      apiKey: 'sk-test',
      oauthProvider: '',
      enabled: true,
      rawPassthrough: { enabled: false, baseUrl: '', auth: 'bearer' },
      pi_ai_provider: '',
    };

    await api.saveProvider(draft);
    await api.saveProvider(draft, 'old-provider');

    const optionalKeys = [
      'oauth_provider',
      'cache_key_injection',
      'discount',
      'quota_checker',
      'timeoutMs',
      'maxConcurrency',
      'stallTtfbMs',
      'stallTtfbBytes',
      'stallMinBps',
      'stallWindowMs',
      'stallGracePeriodMs',
      'raw_passthrough',
      'pi_ai_provider',
      'pi_ai_quirks',
      'responses_extensions',
    ];

    for (const callIndex of [0, 1]) {
      const [, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
      expect(init.method).toBe('PUT');
      const parsedBody = JSON.parse(init.body as string) as Record<string, unknown>;
      for (const key of optionalKeys) {
        expect(key in parsedBody).toBe(false);
      }
    }
  });
});
