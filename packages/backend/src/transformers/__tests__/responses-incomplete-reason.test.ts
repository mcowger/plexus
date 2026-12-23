import { describe, expect, test } from 'bun:test';

import { AnthropicTransformer } from '../anthropic';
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
  const unified = await new ResponsesTransformer().transformResponse(body);
  const responses = await new ResponsesTransformer().formatResponse(unified);
  return {
    chat: (await new OpenAITransformer().formatResponse(unified)).choices[0].finish_reason,
    messages: (await new AnthropicTransformer().formatResponse(unified)).stop_reason,
    responses: responses.incomplete_details?.reason ?? responses.status,
    item: responses.output.at(-1).status,
  };
}

describe('a non-streamed reply from a Responses provider', () => {
  const cutOff = {
    chat: 'length',
    messages: 'max_tokens',
    responses: 'max_output_tokens',
    item: 'incomplete',
  };
  const filtered = {
    chat: 'content_filter',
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
      messages: 'end_turn',
      responses: 'completed',
      item: 'completed',
    });
  });
});
