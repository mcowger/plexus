import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import { mockLogger } from '../../../test/mocks';
import { asFetch } from '../../../test/test-utils';
import { setConfigForTesting } from '../../config';
import { AnthropicTransformer } from '../../transformers/anthropic';
import { OpenAITransformer } from '../../transformers/openai';
import { Dispatcher } from '../dispatch/dispatcher';
import { relaxForcedToolChoice } from '../dispatch/dispatcher-auto-compat';

// Verbatim upstream 400 messages.
const MODEL_REJECTS = 'tool_choice: type "tool" and "any" are not supported for this model.';
const THINKING_REJECTS = 'Thinking may not be enabled when tool_choice forces tool use.';

const errorBody = (message: string) =>
  JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } });

describe('relaxForcedToolChoice', () => {
  for (const message of [MODEL_REJECTS, THINKING_REJECTS]) {
    for (const tool_choice of [{ type: 'any' }, { type: 'tool', name: 'Read' }]) {
      it(`relaxes ${tool_choice.type} on: ${message}`, () => {
        const payload = { model: 'm', tool_choice };

        expect(relaxForcedToolChoice(errorBody(message), payload)).toEqual({
          model: 'm',
          tool_choice: { type: 'auto' },
        });
        expect(payload.tool_choice).toBe(tool_choice);
      });
    }
  }

  it('keeps the parallel flag', () => {
    const payload = { tool_choice: { type: 'any', disable_parallel_tool_use: true } };

    expect(relaxForcedToolChoice(errorBody(MODEL_REJECTS), payload)?.tool_choice).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
  });

  it('does nothing when no choice is forced, so it cannot retry twice', () => {
    for (const payload of [
      {},
      { tool_choice: { type: 'auto' } },
      { tool_choice: { type: 'none' } },
    ]) {
      expect(relaxForcedToolChoice(errorBody(MODEL_REJECTS), payload)).toBeUndefined();
    }
  });

  it('ignores other errors', () => {
    const payload = { tool_choice: { type: 'tool', name: 'Read' } };

    for (const message of [
      "tool_choice: Tool 'Read' not found in provided tools",
      'messages: at least one message is required',
      '',
    ]) {
      expect(relaxForcedToolChoice(errorBody(message), payload)).toBeUndefined();
    }
  });
});

describe('forced tool_choice through the dispatcher', () => {
  const unconfigured = async (): Promise<Response> => {
    throw new Error('fetch mock not configured for test');
  };
  const fetchMock = mock(unconfigured);
  const rejected = (message = MODEL_REJECTS) =>
    new Response(errorBody(message), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  const answered = () =>
    new Response(
      JSON.stringify({
        id: 'msg-1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        model: 'model-1',
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  const sentToolChoices = () =>
    (fetchMock.mock.calls as any[]).map((call) => JSON.parse(call[1].body).tool_choice);

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(unconfigured);
    spyOn(globalThis, 'fetch').mockImplementation(asFetch(fetchMock));
    setConfigForTesting({
      providers: {
        p1: {
          api_base_url: { messages: 'https://p1.example.com' },
          api_key: 'test-key',
          models: { 'model-1': {} },
        },
      },
      models: { alias: { targets: [{ provider: 'p1', model: 'model-1' }] } },
      keys: {},
      failover: { enabled: true, retryableStatusCodes: [500], retryableErrors: [] },
      quotas: [],
    } as any);
  });

  async function chatRequest() {
    const body = {
      model: 'alias',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object' } } }],
      tool_choice: 'required',
    };
    const request = await new OpenAITransformer().parseRequest(body);
    return { ...request, incomingApiType: 'chat', originalBody: body };
  }

  it('sends the choice as asked and does not retry when it is accepted', async () => {
    fetchMock.mockImplementationOnce(async () => answered());

    await new Dispatcher().dispatch(await chatRequest());

    expect(sentToolChoices()).toEqual([{ type: 'any' }]);
  });

  it('retries the same target once with auto when the model rejects it', async () => {
    fetchMock
      .mockImplementationOnce(async () => rejected())
      .mockImplementationOnce(async () => answered());

    const response: any = await new Dispatcher().dispatch(await chatRequest());

    expect(response.plexus?.finalAttemptProvider).toBe('p1');
    expect(sentToolChoices()).toEqual([{ type: 'any' }, { type: 'auto' }]);
    const warning = mockLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('tool_choice'));
    expect(warning).toContain('p1/model-1');
  });

  it('gives up when the retry is rejected too', async () => {
    fetchMock.mockImplementation(async () => rejected());

    await expect(new Dispatcher().dispatch(await chatRequest())).rejects.toThrow();

    expect(sentToolChoices()).toEqual([{ type: 'any' }, { type: 'auto' }]);
  });

  it('returns the rejection to a Messages client, which chose the value itself', async () => {
    fetchMock.mockImplementation(async () => rejected());
    const body = {
      model: 'alias',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
    };
    const request = await new AnthropicTransformer().parseRequest(body);

    await expect(
      new Dispatcher().dispatch({ ...request, incomingApiType: 'messages', originalBody: body })
    ).rejects.toThrow();

    expect(sentToolChoices()).toEqual([{ type: 'any' }]);
  });
});
