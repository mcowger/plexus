import { beforeEach, describe, expect, test } from 'bun:test';

import { setConfigForTesting, validateConfig } from '../../../config';
import { CooldownManager } from '../../runtime/cooldown-manager';
import { Router } from '../router';

const alias = 'video-alias';

function useVideoConfig() {
  setConfigForTesting(
    validateConfig(
      JSON.stringify({
        providers: {
          wokey: {
            api_base_url: { 'wokey-videos': 'https://wokey.example/v1' },
            api_key: 'k',
            models: {
              'vid-wokey': { type: 'video', access_via: ['wokey-videos'] },
            },
          },
          chatOnly: {
            api_base_url: { chat: 'https://chat.example/v1' },
            api_key: 'k',
            models: { 'vid-chat-only': { type: 'video' } },
          },
          textProvider: {
            api_base_url: {
              'openrouter-videos': 'https://openrouter.example/api/v1',
              chat: 'https://text.example/v1',
            },
            api_key: 'k',
            models: { 'text-model': { type: 'text' } },
          },
          openrouter: {
            api_base_url: {
              'openrouter-videos': 'https://openrouter.example/api/v1',
            },
            api_key: 'k',
            models: { 'vid-openrouter': { type: 'video' } },
          },
        },
        models: {
          [alias]: {
            type: 'video',
            target_groups: [
              {
                name: 'default',
                selector: 'in_order',
                targets: [
                  { provider: 'wokey', model: 'vid-wokey' },
                  { provider: 'chatOnly', model: 'vid-chat-only' },
                  { provider: 'textProvider', model: 'text-model' },
                  { provider: 'openrouter', model: 'vid-openrouter' },
                ],
              },
            ],
          },
        },
        keys: {},
      })
    )
  );
}

describe('Router.resolveCandidates - video requests', () => {
  beforeEach(async () => {
    useVideoConfig();
    await CooldownManager.getInstance().clearCooldown();
  });

  test('keeps only video models with a resolvable video target type', async () => {
    const candidates = await Router.resolveCandidates(alias, 'videos:openrouter');

    expect(candidates.map((c) => `${c.provider}/${c.model}`)).toEqual([
      'wokey/vid-wokey',
      'openrouter/vid-openrouter',
    ]);
  });

  test('never returns a text-typed model for a video request', async () => {
    const candidates = await Router.resolveCandidates(alias, 'videos');

    expect(candidates.some((c) => c.model === 'text-model')).toBe(false);
  });
});
