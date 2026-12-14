import { describe, expect, it } from 'bun:test';

import { PiAiQuirksSchema } from '../src/provider-presets';

describe('PiAiQuirksSchema OMP history compat', () => {
  it('accepts OMP history and reasoning replay fields', () => {
    const compat = {
      requiresAssistantContentForToolCalls: false,
      allowsSyntheticReasoningContentForToolCalls: false,
      syntheticReasoningContentFallback: '',
      requiresReasoningContentForToolCalls: true,
      requiresReasoningContentForAllAssistantTurns: true,
      replayReasoningContent: true,
      filterReasoningHistory: false,
      reasoningContentField: 'reasoning_content',
    } as const;

    const parsed = PiAiQuirksSchema.parse({
      chat: { api: 'openai-completions', compat },
    });

    expect(parsed.chat?.compat).toEqual(compat);
  });

  it('rejects an unknown reasoning content field', () => {
    expect(() =>
      PiAiQuirksSchema.parse({
        chat: {
          api: 'openai-completions',
          compat: { reasoningContentField: 'thinking' },
        },
      })
    ).toThrow();
  });
});
