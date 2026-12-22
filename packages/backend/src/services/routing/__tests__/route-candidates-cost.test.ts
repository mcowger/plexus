import { beforeEach, describe, expect, test } from 'bun:test';

import { registerSpy } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import type { UnifiedChatRequest } from '../../../types/unified';
import { estimateInputTokens } from '../../../utils/estimate-tokens';
import { CooldownManager, type Target } from '../../runtime/cooldown-manager';
import { resolveRouteCandidates } from '../route-candidates';

const body = {
  messages: [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'The quick brown fox jumps over the lazy dog. '.repeat(20),
          cache_control: { type: 'ephemeral' },
        },
      ],
    },
  ],
};
const promptTokens = estimateInputTokens(body, 'messages');

function configureThreshold(threshold: number) {
  const provider = (pricing: object) => ({
    type: 'openai',
    api_base_url: 'https://example.com/v1',
    models: { m: { pricing } },
  });
  setConfigForTesting({
    providers: {
      tiered: provider({
        source: 'defined',
        range: [
          { lower_bound: 0, upper_bound: threshold, input_per_m: 1, output_per_m: 1 },
          { lower_bound: threshold + 1, upper_bound: Infinity, input_per_m: 10, output_per_m: 10 },
        ],
      }),
      flat: provider({ source: 'simple', input: 5, output: 5 }),
    },
    models: {
      alias: {
        target_groups: [
          {
            name: 'default',
            selector: 'cost',
            targets: [
              { provider: 'tiered', model: 'm' },
              { provider: 'flat', model: 'm' },
            ],
          },
        ],
      },
    },
    keys: {},
  } as any);
}

describe('cost routing with tiered pricing', () => {
  beforeEach(() => {
    registerSpy(CooldownManager.getInstance(), 'filterHealthyTargets').mockImplementation(
      async (targets: Target[]) => targets
    );
  });

  test.each([
    ['at', promptTokens, ['tiered', 'flat']],
    ['over', promptTokens - 1, ['flat', 'tiered']],
  ])('orders targets for a prompt %s the threshold', async (_name, threshold, expected) => {
    configureThreshold(threshold);
    const request = {
      model: 'alias',
      incomingApiType: 'messages',
      messages: [],
      originalBody: body,
    } as UnifiedChatRequest;

    const candidates = await resolveRouteCandidates(request, [], null, () => {});

    expect(candidates.map((c) => c.provider)).toEqual(expected);
  });
});
