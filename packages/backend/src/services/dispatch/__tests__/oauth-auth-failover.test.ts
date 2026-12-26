import { beforeEach, describe, expect, test } from 'bun:test';

import { registerSpy } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import type { UnifiedChatRequest } from '../../../types/unified';
import { OAuthAuthenticationError } from '../../oauth/oauth-auth-error';
import { OAuthAuthManager } from '../../oauth/oauth-auth-manager';
import { CooldownManager } from '../../runtime/cooldown-manager';
import { Dispatcher } from '../dispatcher';

const chatRequest: UnifiedChatRequest = {
  model: 'alias',
  messages: [{ role: 'user', content: 'hello' }],
  incomingApiType: 'chat',
  stream: false,
};

function configure(kind: 'chat' | 'image', failoverEnabled = true) {
  const image = kind === 'image';
  const model = image ? { type: 'image', access_via: ['codex-images'] } : {};
  const oauthProvider = image ? 'openai-codex' : 'anthropic';
  setConfigForTesting({
    providers: {
      first: {
        api_base_url: `oauth://${oauthProvider}`,
        oauth_provider: oauthProvider,
        oauth_account: 'account',
        models: { m: model },
      },
      second: {
        ...(image ? {} : { type: 'chat' }),
        api_base_url: 'https://second.example/v1',
        api_key: 'key',
        models: { m: image ? { type: 'image', access_via: ['openai-images'] } : {} },
      },
    },
    models: {
      alias: {
        ...(image ? { type: 'image' } : {}),
        selector: 'in_order',
        targets: [
          { provider: 'first', model: 'm' },
          { provider: 'second', model: 'm' },
        ],
      },
    },
    keys: {},
    quotas: [],
    // Deliberately lists no matching status or network token.
    failover: { enabled: failoverEnabled, retryableStatusCodes: [], retryableErrors: [] },
  } as unknown as Parameters<typeof setConfigForTesting>[0]); // partial fixture
}

const authError = () => new OAuthAuthenticationError('OAuth sign-in required', Date.now() + 60_000);

const chatSuccess = () =>
  Response.json({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  });

describe('OAuth authentication failover', () => {
  beforeEach(async () => {
    OAuthAuthManager.resetForTesting();
    await CooldownManager.getInstance().clearCooldown();
  });

  const failureSpy = () => registerSpy(CooldownManager.getInstance(), 'markProviderFailure');
  const getApiKeySpy = () => registerSpy(OAuthAuthManager.getInstance(), 'getApiKey');

  test('fails over without a model cooldown when credentials cannot be acquired', async () => {
    configure('chat');
    getApiKeySpy().mockRejectedValue(new Error('wrapped', { cause: authError() }));
    const fetch = registerSpy(globalThis, 'fetch').mockResolvedValue(chatSuccess());
    const failure = failureSpy();

    const response = await new Dispatcher().dispatch(chatRequest);

    expect(response.plexus?.provider).toBe('second');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
  });

  test('fails over when the refresh after an upstream 401 cannot authenticate', async () => {
    configure('chat');
    getApiKeySpy().mockImplementation(
      async (...[, , options]: Parameters<OAuthAuthManager['getApiKey']>) => {
        if (options?.forceRefresh) throw authError();
        return 'stale-token';
      }
    );
    registerSpy(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('expired', { status: 401 }))
      .mockResolvedValueOnce(chatSuccess());
    const failure = failureSpy();

    const response = await new Dispatcher().dispatch(chatRequest);

    expect(response.plexus?.provider).toBe('second');
    expect(failure).not.toHaveBeenCalled();
  });

  test('does not try another target when failover is disabled', async () => {
    configure('chat', false);
    getApiKeySpy().mockRejectedValue(authError());
    const fetch = registerSpy(globalThis, 'fetch');
    const failure = failureSpy();

    await expect(new Dispatcher().dispatch(chatRequest)).rejects.toThrow('OAuth sign-in required');
    expect(fetch).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  test('does not fail over for a caller that cancelled during credential acquisition', async () => {
    configure('chat');
    const controller = new AbortController();
    getApiKeySpy().mockImplementation(async () => {
      controller.abort();
      throw authError();
    });
    const fetch = registerSpy(globalThis, 'fetch');

    await expect(new Dispatcher().dispatch(chatRequest, controller.signal)).rejects.toMatchObject({
      routingContext: { statusCode: 499 },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('fails over image generation without a model cooldown', async () => {
    configure('image');
    getApiKeySpy().mockRejectedValue(authError());
    registerSpy(globalThis, 'fetch').mockResolvedValue(
      Response.json({ created: 1, data: [{ b64_json: 'AA==' }] })
    );
    const failure = failureSpy();

    const response = await new Dispatcher().dispatchImageGenerations({
      model: 'alias',
      prompt: 'A fox',
      incomingApiType: 'images',
    });

    expect(response.plexus?.provider).toBe('second');
    expect(failure).not.toHaveBeenCalled();
  });
});
