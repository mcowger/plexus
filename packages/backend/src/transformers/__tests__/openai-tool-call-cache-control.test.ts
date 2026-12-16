import { describe, expect, it } from 'bun:test';

import { parseAnthropicRequest } from '../anthropic/request-parser';
import { OpenAITransformer } from '../openai';

const MARK = { type: 'ephemeral' };
const toolCall = (payload: any) => payload.messages.find((m: any) => m.tool_calls).tool_calls[0];

describe('cache_control on a tool call sent to a chat upstream', () => {
  it('is not added when a Messages request is translated', async () => {
    const body = {
      model: 'alias',
      max_tokens: 64,
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Read',
              input: { cache_control: 'mine' },
              cache_control: MARK,
            },
          ],
        },
      ],
    };
    const request = {
      ...(await parseAnthropicRequest(body)),
      incomingApiType: 'messages',
      originalBody: body,
    };
    const built = await new OpenAITransformer().transformRequest(request);

    expect(toolCall(built)).toEqual({
      id: 't1',
      type: 'function',
      function: { name: 'Read', arguments: '{"cache_control":"mine"}' },
    });
    // The marker stays on the request for a later Messages target.
    expect(toolCall(request)).toHaveProperty('cache_control', MARK);
  });

  it('is left alone when a chat client sent it', async () => {
    const call = {
      id: 't1',
      type: 'function',
      function: { name: 'Read', arguments: '{}' },
      cache_control: MARK,
    };
    const body = {
      model: 'alias',
      messages: [{ role: 'assistant', content: null, tool_calls: [call] }],
    };
    const request = await new OpenAITransformer().parseRequest(body);
    const built = await new OpenAITransformer().transformRequest({
      ...request,
      incomingApiType: 'chat',
      originalBody: body,
    });

    expect(toolCall(built)).toEqual(call);
  });
});
