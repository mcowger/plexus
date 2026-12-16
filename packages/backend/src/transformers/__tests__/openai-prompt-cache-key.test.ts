import { describe, expect, it } from 'bun:test';

import { AnthropicTransformer } from '../anthropic';
import { OpenAITransformer } from '../openai';

const body = { model: 'm', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] };

async function parse(extra: Record<string, unknown> = {}) {
  const originalBody = { ...body, ...extra };
  const request = await new OpenAITransformer().parseRequest(originalBody);
  return { ...request, incomingApiType: 'chat', originalBody };
}

describe('Chat prompt_cache_key', () => {
  it('is kept when the client sends one', async () => {
    expect((await parse({ prompt_cache_key: 'chat-1' })).prompt_cache_key).toBe('chat-1');
  });

  it.each([{}, { prompt_cache_key: null }])('is absent for %j', async (extra) => {
    expect(await parse(extra)).not.toHaveProperty('prompt_cache_key');
  });

  it('is not sent to a Messages target, which would reject it', async () => {
    const request = await parse({ prompt_cache_key: 'chat-1' });
    const payload = await new AnthropicTransformer().transformRequest(request);
    expect(payload).not.toHaveProperty('prompt_cache_key');
  });
});
