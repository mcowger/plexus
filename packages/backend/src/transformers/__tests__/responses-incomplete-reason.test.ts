import { describe, expect, test } from 'bun:test';

import type { UnifiedChatResponse } from '../../types/unified';
import { AnthropicTransformer } from '../anthropic';
import { GeminiTransformer } from '../gemini';
import { OpenAITransformer } from '../openai';
import { ResponsesTransformer } from '../responses';

const reply = (status: string, incomplete_details: object | null) => ({
  id: 'r1',
  object: 'response',
  created_at: 1,
  model: 'm',
  status,
  incomplete_details,
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Trunc' }] },
  ],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
});

async function reasonsFor(body: object) {
  return clientReasons(await new ResponsesTransformer().transformResponse(body));
}

async function clientReasons(unified: UnifiedChatResponse) {
  const responses = await new ResponsesTransformer().formatResponse(unified);
  return {
    chat: (await new OpenAITransformer().formatResponse(unified)).choices[0].finish_reason,
    gemini: (await new GeminiTransformer().formatResponse(unified)).candidates[0].finishReason,
    messages: (await new AnthropicTransformer().formatResponse(unified)).stop_reason,
    responses: responses.incomplete_details?.reason ?? responses.status,
    item: responses.output.at(-1).status,
  };
}

describe('a non-streamed reply that did not finish', () => {
  const cutOff = {
    chat: 'length',
    gemini: 'MAX_TOKENS',
    messages: 'max_tokens',
    responses: 'max_output_tokens',
    item: 'incomplete',
  };
  const filtered = {
    chat: 'content_filter',
    gemini: 'SAFETY',
    messages: 'refusal',
    responses: 'content_filter',
    item: 'incomplete',
  };

  test.each([
    { name: 'cut off at the token limit', details: { reason: 'max_output_tokens' }, want: cutOff },
    { name: 'incomplete without a reason', details: null, want: cutOff },
    { name: 'stopped by a content filter', details: { reason: 'content_filter' }, want: filtered },
  ])('$name keeps its reason for every client', async ({ details, want }) => {
    expect(await reasonsFor(reply('incomplete', details))).toEqual(want);
  });

  test('completed is unchanged', async () => {
    expect(await reasonsFor(reply('completed', null))).toEqual({
      chat: 'stop',
      gemini: 'STOP',
      messages: 'end_turn',
      responses: 'completed',
      item: 'completed',
    });
  });

  test('a refusal from a Messages provider is reported as filtered', async () => {
    const unified = await new AnthropicTransformer().transformResponse({
      id: 'm1',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [{ type: 'text', text: 'Trunc' }],
      stop_reason: 'refusal',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(await clientReasons(unified)).toEqual(filtered);
  });
});
