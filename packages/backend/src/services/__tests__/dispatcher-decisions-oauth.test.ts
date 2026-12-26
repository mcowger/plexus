import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  type Mock,
  mock,
  spyOn,
  test,
} from 'bun:test';

import { type PlexusConfig, setConfigForTesting } from '../../config';
import type { UnifiedDecisionsRequest } from '../../types/unified';
import { Dispatcher } from '../dispatch/dispatcher';
import { OAuthAuthenticationError } from '../oauth/oauth-auth-error';
import { OAuthAuthManager } from '../oauth/oauth-auth-manager';
import { ConcurrencyTracker } from '../runtime/concurrency-tracker';
import { CooldownManager } from '../runtime/cooldown-manager';

function config(oauthProvider: string, fallback = false) {
  return {
    providers: {
      backup: {
        api_base_url: 'https://backup.example/v1',
        api_key: 'backup',
        models: { 'jev-latest': { type: 'decisions', access_via: ['systemone'] } },
      },
      sub: {
        api_base_url: 'oauth://',
        api_key: 'oauth',
        oauth_provider: oauthProvider,
        oauth_account: 'sub',
        models: {
          'jev-latest': { type: 'decisions', access_via: ['systemone'] },
        },
      },
    },
    models: {
      judge: {
        selector: 'in_order',
        type: 'decisions',
        targets: [
          { provider: 'sub', model: 'jev-latest' },
          ...(fallback ? [{ provider: 'backup', model: 'jev-latest' }] : []),
        ],
      },
    },
    keys: {},
    failover: { enabled: true, retryableStatusCodes: [500], retryableErrors: [] },
    quotas: [],
  } as unknown as PlexusConfig; // partial fixture, unvalidated by design
}

const request: UnifiedDecisionsRequest = {
  model: 'judge',
  state: 'The page is blank.',
  questions: { is_bug: { type: 'noul', instructions: 'Is this a defect?' } },
  incomingApiType: 'decisions',
  requestId: 'decisions-oauth',
};

describe('Dispatcher decisions over OAuth', () => {
  let fetchSpy: Mock<typeof fetch>;
  let getApiKey: Mock<OAuthAuthManager['getApiKey']>;

  beforeEach(async () => {
    await CooldownManager.getInstance().clearCooldown();
    ConcurrencyTracker.resetForTesting();
    OAuthAuthManager.resetForTesting();
    getApiKey = spyOn(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue('st-token');
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.16.0',
            answers: { is_bug: { type: 'noul', noul: 0.9 } },
            usage: { input_tokens: 40, output_tokens: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as unknown as typeof fetch
    ); // Bun's fetch also carries `preconnect`
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    OAuthAuthManager.resetForTesting();
    await CooldownManager.getInstance().clearCooldown();
    ConcurrencyTracker.resetForTesting();
  });

  test('posts to Stencil System One with the OAuth token', async () => {
    setConfigForTesting(config('stencil'));

    const response = await new Dispatcher().dispatchDecisions({ ...request });

    expect(getApiKey).toHaveBeenCalledWith('stencil', 'sub');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.stencil.so/v1/systemone');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer st-token',
      'X-Stencil-Client': 'plexus',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'jev-latest',
      state: request.state,
      questions: request.questions,
    });
    expect(response.usage).toEqual({ input_tokens: 40, output_tokens: 5 });
    expect(response.plexus).toMatchObject({
      provider: 'sub',
      apiType: 'decisions',
      targetApiType: 'systemone',
    });
  });

  for (const stage of ['initial acquisition', 'refresh after 401']) {
    test(`fails over without penalizing Stencil on ${stage}`, async () => {
      setConfigForTesting(config('stencil', true));
      if (stage === 'refresh after 401') {
        getApiKey.mockResolvedValueOnce('stale');
        fetchSpy.mockResolvedValueOnce(new Response('expired', { status: 401 }));
      }
      getApiKey.mockRejectedValueOnce(
        new OAuthAuthenticationError('refresh failed', Date.now() + 60_000)
      );
      const dispatcher = new Dispatcher();
      const failed = mock();
      dispatcher.setUsageStorage({
        recordFailedAttempt: failed,
        recordSuccessfulAttempt: mock(),
        saveError: mock(),
        emitUpdatedAsync: mock(),
      } as unknown as Parameters<Dispatcher['setUsageStorage']>[0]);
      const response = await dispatcher.dispatchDecisions({ ...request });
      expect(response.plexus?.provider).toBe('backup');
      expect(failed).not.toHaveBeenCalled();
      expect(await CooldownManager.getInstance().isProviderHealthy('sub', 'jev-latest')).toBe(true);
    });
  }

  test('cools the target down when no token can be obtained', async () => {
    setConfigForTesting(config('stencil'));
    getApiKey.mockRejectedValue(new Error('Not authenticated'));

    await expect(new Dispatcher().dispatchDecisions({ ...request })).rejects.toThrow(
      'Not authenticated'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await CooldownManager.getInstance().isProviderHealthy('sub', 'jev-latest')).toBe(false);
  });

  test('rejects other OAuth providers without requesting a token', async () => {
    setConfigForTesting(config('openai-codex'));

    await expect(new Dispatcher().dispatchDecisions({ ...request })).rejects.toThrow(
      'OAuth provider openai-codex cannot serve decisions requests'
    );
    expect(getApiKey).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
