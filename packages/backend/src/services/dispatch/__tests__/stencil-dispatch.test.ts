import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import type { UnifiedChatRequest } from '../../../types/unified';
import { OAuthAuthManager } from '../../oauth/oauth-auth-manager';
import { nativeOAuthApiType, type PreparedOAuthRequest } from '../../oauth/oauth-native-request';
import type { RouteResult } from '../../routing/router';
import { buildRequestPayload, NATIVE_OAUTH_STASH } from '../request-payload-builder';
import { TransformerFactory } from '../transformer-factory';

const routeFor = (model: string) =>
  ({
    provider: 'pass',
    model,
    config: {
      api_base_url: 'oauth://',
      oauth_provider: 'stencil',
      oauth_account: 'me',
    },
  }) as unknown as RouteResult;

async function dispatch(
  model: string,
  incoming: string,
  body: Record<string, unknown>,
  extra = {}
) {
  const route = routeFor(model);
  const apiType = nativeOAuthApiType('stencil', model)!;
  const request = {
    requestId: 'r1',
    model,
    incomingApiType: incoming,
    originalBody: body,
    messages: [{ role: 'user', content: 'hi' }],
    ...extra,
  } as unknown as UnifiedChatRequest;
  const result = await buildRequestPayload(
    request,
    route,
    TransformerFactory.getTransformer(apiType),
    apiType
  );
  const prepared = (route as unknown as Record<symbol, PreparedOAuthRequest>)[NATIVE_OAUTH_STASH]!;
  return { ...result, url: prepared.url, headers: prepared.headers };
}

const messages = [{ role: 'user', content: 'hi' }];

describe('Stencil OAuth dispatch', () => {
  beforeEach(() => {
    OAuthAuthManager.resetForTesting();
    spyOn(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue('stencil-access');
  });
  afterEach(() => OAuthAuthManager.resetForTesting());

  test('removes tool strict only for DeepSeek chat models', async () => {
    const tool = {
      type: 'function',
      function: { name: 'f', strict: true, parameters: { type: 'object', properties: {} } },
    };
    const body = { model: 'alias', messages, tools: [tool] };

    const deepseek = await dispatch('deepseek/deepseek-v4.1-flash', 'chat', body);
    const other = await dispatch('google/gemini-x', 'chat', body);

    expect(deepseek.payload.tools[0].function).toEqual({
      name: 'f',
      parameters: tool.function.parameters,
    });
    expect(other.payload.tools[0].function.strict).toBe(true);
    expect(tool.function.strict).toBe(true);
  });

  test('chat models pass through to /v1/chat/completions', async () => {
    const body = { model: 'alias', messages, temperature: 0.2 };
    const out = await dispatch('google/gemini-x', 'chat', body, {
      cacheRoutingHeaders: { session_id: 'sess-1' },
    });
    expect(out.url).toBe('https://cloud.stencil.so/v1/chat/completions');
    expect(out.headers.Authorization).toBe('Bearer stencil-access');
    expect(out.headers['X-Session-ID']).toBe('sess-1');
    expect(out.payload).toEqual({ ...body, model: 'google/gemini-x' });
    expect(out.bypassTransformation).toBe(true);
  });

  test('anthropic models use /v1/messages without Claude Code masking', async () => {
    const body = {
      model: 'alias',
      system: 'Be brief.',
      max_tokens: 64,
      messages,
    };
    const out = await dispatch('anthropic/claude-x', 'messages', body, {
      anthropicBeta: 'some-beta',
    });
    expect(out.url).toBe('https://cloud.stencil.so/v1/messages');
    expect(out.headers['anthropic-version']).toBe('2023-06-01');
    expect(out.headers['anthropic-beta']).toBe('some-beta');
    expect(out.headers['x-app']).toBeUndefined();
    expect(out.payload).toEqual({ ...body, model: 'anthropic/claude-x' });
  });

  test('openai models use /v1/responses without Codex adornment', async () => {
    const body = { model: 'alias', input: 'hi' };
    const out = await dispatch('openai/gpt-x', 'responses', body);
    expect(out.url).toBe('https://cloud.stencil.so/v1/responses');
    expect(out.payload).toEqual({
      model: 'openai/gpt-x',
      input: 'hi',
      store: false,
    });
  });

  test('a chat client is transformed to Messages for an anthropic model', async () => {
    const out = await dispatch('anthropic/claude-x', 'chat', {
      model: 'alias',
      messages,
    });
    expect(out.url).toBe('https://cloud.stencil.so/v1/messages');
    expect(out.bypassTransformation).toBe(false);
    expect(out.payload.model).toBe('anthropic/claude-x');
    expect(out.payload.max_tokens).toBeGreaterThan(0);
    expect(out.payload.system).toBeUndefined();
  });

  test.each([
    ['priority', 'fast'],
    ['ultrafast', 'ultrafast'],
  ])('%s tier travels as x-stencil-speed, not in the body', async (tier, speed) => {
    const out = await dispatch(
      'openai/gpt-x',
      'responses',
      { model: 'alias', input: 'hi' },
      { serviceTier: tier }
    );
    expect(out.headers['x-stencil-speed']).toBe(speed);
    expect(out.payload.service_tier).toBeUndefined();
  });

  test('a Messages body speed field becomes the header', async () => {
    const out = await dispatch('anthropic/claude-x', 'messages', {
      model: 'alias',
      max_tokens: 64,
      speed: 'fast',
      messages,
    });
    expect(out.headers['x-stencil-speed']).toBe('fast');
    expect(out.payload.speed).toBeUndefined();
  });
});
