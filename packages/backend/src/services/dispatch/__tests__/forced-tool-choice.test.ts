import { describe, expect, it } from 'bun:test';

import { ProviderConfigSchema } from '../../../config';
import { AnthropicTransformer } from '../../../transformers/anthropic';
import { OpenAITransformer } from '../../../transformers/openai';
import type { RouteResult } from '../../routing/router';
import { buildRequestPayload } from '../request-payload-builder';

const route = (model: string, extraBody?: Record<string, unknown>): RouteResult => ({
  provider: 'claude',
  model,
  config: ProviderConfigSchema.parse({
    api_base_url: 'https://api.anthropic.com/v1',
    api_key: 'test-key',
    ...(extraBody ? { extraBody } : {}),
  }),
});

async function chatToolChoice(target: RouteResult) {
  const body = {
    model: 'alias',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  };
  const request = await new OpenAITransformer().parseRequest(body);
  request.model = target.model; // the dispatcher resolves the alias first
  request.incomingApiType = 'chat';
  request.originalBody = body;
  const { payload } = await buildRequestPayload(
    request,
    target,
    new AnthropicTransformer(),
    'messages'
  );
  return payload.tool_choice;
}

describe('forced tool_choice through buildRequestPayload', () => {
  it('reaches a model that supports it', async () => {
    expect(await chatToolChoice(route('claude-opus-5'))).toEqual({ type: 'any' });
  });

  it('becomes auto on a model that rejects it', async () => {
    expect(await chatToolChoice(route('claude-opus-5-5'))).toEqual({ type: 'auto' });
  });

  it('sees manual thinking that is only added after the transform', async () => {
    const thinking = { type: 'enabled', budget_tokens: 2048 };

    expect(await chatToolChoice(route('claude-haiku-4-5', { thinking }))).toEqual({ type: 'auto' });
  });

  it('is left as written for a Messages client', async () => {
    const body = {
      model: 'alias',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
    };
    const transformer = new AnthropicTransformer();
    const request = await transformer.parseRequest(body);
    request.incomingApiType = 'messages';
    request.originalBody = body;
    const { payload } = await buildRequestPayload(
      request,
      route('claude-opus-5-5'),
      transformer,
      'messages'
    );

    expect(payload.tool_choice).toEqual({ type: 'any' });
  });
});
