import { describe, expect, test } from 'bun:test';

import type { RouteResult } from '../../routing/router';
import { resolveVideoProviderBaseUrl, selectTargetApiType } from '../provider-api-selection';

function route(
  config: Record<string, unknown>,
  modelConfig?: Record<string, unknown>
): RouteResult {
  return {
    provider: 'videoProvider',
    model: 'video-model',
    config,
    modelConfig,
  } as unknown as RouteResult;
}

const videoOnly = { 'openrouter-videos': 'https://openrouter.example/api/v1' };
const wokeyFirst = {
  'wokey-videos': 'https://wokey.example/v1',
  chat: 'https://chat.example/v1',
};

describe('selectTargetApiType - video requests', () => {
  test('uses the video type the model declares, whatever the client dialect', () => {
    const result = selectTargetApiType(
      route(
        { api_base_url: wokeyFirst, api_key: 'k' },
        { type: 'video', access_via: ['wokey-videos'] }
      ),
      'videos:openrouter'
    );

    expect(result.targetApiType).toBe('wokey-videos');
  });

  test('uses the single video key of the provider when the model declares none', () => {
    const result = selectTargetApiType(
      route(
        {
          api_base_url: { ...videoOnly, chat: 'https://chat.example/v1' },
          api_key: 'k',
        },
        { type: 'video' }
      ),
      'videos:openai'
    );

    expect(result.targetApiType).toBe('openrouter-videos');
  });

  test('selects no target when the provider has several video keys and the model declares none', () => {
    const result = selectTargetApiType(
      route(
        {
          api_base_url: {
            'openrouter-videos': 'https://openrouter.example/api/v1',
            'wokey-videos': 'https://wokey.example/v1',
          },
          api_key: 'k',
        },
        { type: 'video' }
      ),
      'videos'
    );

    expect(result.targetApiType).toBeUndefined();
  });

  test('selects no target when the provider has no video key and the model declares none', () => {
    const result = selectTargetApiType(
      route({ api_base_url: { chat: 'https://chat.example/v1' }, api_key: 'k' }, { type: 'video' }),
      'videos'
    );

    expect(result.targetApiType).toBeUndefined();
  });

  test('never returns a video type for a text request, even when listed first', () => {
    const result = selectTargetApiType(route({ api_base_url: wokeyFirst, api_key: 'k' }), 'chat');

    expect(result.targetApiType).toBe('chat');
  });
});

describe('resolveVideoProviderBaseUrl', () => {
  test('returns the base URL under the exact video key, without a trailing slash', () => {
    expect(resolveVideoProviderBaseUrl(route({ api_base_url: wokeyFirst }), 'wokey-videos')).toBe(
      'https://wokey.example/v1'
    );
  });

  test('never falls back to a text base URL when the video key is missing', () => {
    expect(() =>
      resolveVideoProviderBaseUrl(
        route({ api_base_url: { chat: 'https://chat.example/v1' } }),
        'wokey-videos'
      )
    ).toThrow(/wokey-videos/);
  });
});
