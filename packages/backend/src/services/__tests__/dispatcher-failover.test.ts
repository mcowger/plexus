import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';

import { mockLogger } from '../../../test/mocks';
import { setConfigForTesting } from '../../config';
import type { UnifiedChatRequest } from '../../types/unified';
import { isRecord } from '../../utils/is-record';
// Globally mocked in test/bun-test.setup.ts — imported here only to assert on
// the warn calls the strip-and-retry paths emit.
import { logger } from '../../utils/logger';
import { Dispatcher } from '../dispatch/dispatcher';
import { MAX_PROVIDER_ERROR_BODY_BYTES } from '../dispatch/error-body';
import { StickySessionManager } from '../routing/sticky-session-manager';
import { CooldownManager } from '../runtime/cooldown-manager';

const fetchMock: any = mock(async (): Promise<any> => {
  throw new Error('fetch mock not configured for test');
});

beforeEach(() => {
  spyOn(globalThis, 'fetch').mockImplementation(fetchMock as any);
});

/** Parses the JSON body sent on the Nth fetch call, validated at the boundary. */
function sentJsonBody(callIndex: number): Record<string, unknown> {
  const call = fetchMock.mock.calls[callIndex];
  const init: unknown = Array.isArray(call) ? call[1] : undefined;
  if (
    typeof init !== 'object' ||
    init === null ||
    !('body' in init) ||
    typeof init.body !== 'string'
  ) {
    throw new Error(`fetch call ${callIndex} has no string body`);
  }
  const parsed: unknown = JSON.parse(init.body);
  if (!isRecord(parsed)) throw new Error(`fetch call ${callIndex} body is not a JSON object`);
  return parsed;
}

function makeConfig(options?: { failoverEnabled?: boolean; targetCount?: number }) {
  const failoverEnabled = options?.failoverEnabled ?? true;
  const targetCount = options?.targetCount ?? 2;

  const providers: Record<string, any> = {
    p1: {
      type: 'chat',
      api_base_url: 'https://p1.example.com/v1',
      api_key: 'test-key-p1',
      models: { 'model-1': {} },
    },
    p2: {
      type: 'chat',
      api_base_url: 'https://p2.example.com/v1',
      api_key: 'test-key-p2',
      models: { 'model-2': {} },
    },
    p3: {
      type: 'chat',
      api_base_url: 'https://p3.example.com/v1',
      api_key: 'test-key-p3',
      models: { 'model-3': {} },
    },
  };

  const orderedTargets = [
    { provider: 'p1', model: 'model-1' },
    { provider: 'p2', model: 'model-2' },
    { provider: 'p3', model: 'model-3' },
  ].slice(0, targetCount);

  return {
    providers,
    models: {
      'test-alias': {
        selector: 'in_order',
        targets: orderedTargets,
      },
    },
    keys: {},
    failover: {
      enabled: failoverEnabled,
      retryableStatusCodes: [500, 502, 503, 504, 429],
      retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'],
    },
    quotas: [],
  } as any;
}

function makeChatRequest(stream = false): UnifiedChatRequest {
  return {
    model: 'test-alias',
    messages: [{ role: 'user', content: 'hello' }],
    incomingApiType: 'chat',
    stream,
  };
}

/**
 * A chat request whose outbound provider payload actually CONTAINS the
 * fields the same-target strip-and-retry tests below name as "unsupported"
 * (`safety_identifier`, `prompt_cache_key`) — via `originalBody`, since
 * OpenAITransformer.transformRequest only carries unmapped fields through
 * when `incomingApiType === 'chat'` (same-format) AND `originalBody` is set.
 * Needed so `deleteDottedPath` actually finds and removes something
 * (`deleted: true`); the call site now correctly refuses to retry a strip
 * that didn't remove anything, so a fixture that never put the field in the
 * payload in the first place would no longer exercise the retry at all.
 */
function makeChatRequestWithUnsupportedParams(): UnifiedChatRequest {
  return {
    model: 'test-alias',
    messages: [{ role: 'user', content: 'hello' }],
    incomingApiType: 'chat',
    stream: false,
    originalBody: {
      model: 'test-alias',
      messages: [{ role: 'user', content: 'hello' }],
      safety_identifier: 'safety-abc',
      prompt_cache_key: 'cache-key-123',
    },
  } as any;
}

function successChatResponse(model: string) {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${model}`,
      object: 'chat.completion',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function errorResponse(status: number, message: string) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// --- T3: thinking-signature failover recovery helpers -----------------------

function makeAnthropicMessagesConfig(options?: { targetCount?: number }) {
  const targetCount = options?.targetCount ?? 1;
  // api_base_url uses the record/map form ({ messages: <url> }) rather than a
  // bare string so getProviderTypes()/resolveProviderBaseUrl() resolve the
  // 'messages' API type explicitly (the string-URL inference path only
  // recognizes 'messages' for URLs containing "anthropic.com" — see
  // config.ts's getProviderTypes()).
  const providers: Record<string, any> = {
    p1: {
      api_base_url: { messages: 'https://p1.example.com' },
      api_key: 'test-key-p1',
      useClaudeMasking: false,
      models: { 'model-1': {} },
    },
    p2: {
      api_base_url: { messages: 'https://p2.example.com' },
      api_key: 'test-key-p2',
      useClaudeMasking: false,
      models: { 'model-2': {} },
    },
  };

  const orderedTargets = [
    { provider: 'p1', model: 'model-1' },
    { provider: 'p2', model: 'model-2' },
  ].slice(0, targetCount);

  return {
    providers,
    models: {
      'claude-alias': {
        selector: 'in_order',
        targets: orderedTargets,
      },
    },
    keys: {},
    failover: {
      enabled: true,
      retryableStatusCodes: [500, 502, 503, 504, 429],
      retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'],
    },
    quotas: [],
  } as any;
}

function makeMessagesRequest(messages: any[], extra: Record<string, any> = {}): UnifiedChatRequest {
  return {
    model: 'claude-alias',
    // Unified `messages` is required by the type but unused on the
    // pass-through path — the bypass path clones `originalBody` verbatim.
    messages: [{ role: 'user', content: 'hello' }],
    incomingApiType: 'messages',
    originalBody: {
      model: 'claude-alias',
      max_tokens: 1024,
      messages,
      ...extra,
    },
  } as any;
}

function thinkingSignatureErrorResponse() {
  // Verbatim production body from the task brief.
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages.3.content.0: Invalid `signature` in `thinking` block',
      },
      request_id: 'req_test123',
    }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  );
}

/**
 * The MISSING-signature variant a strict gateway returns for an unsigned
 * `thinking` block — Anthropic's own wording for a replayed `reasoning_content`
 * with no signature attached.
 */
function missingSignatureErrorResponse() {
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages.1.content.0.thinking.signature: Field required',
      },
      request_id: 'req_test456',
    }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  );
}

function successMessagesResponse(model: string) {
  return new Response(
    JSON.stringify({
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      model,
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function messagesWithStaleThinking() {
  return [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'stale reasoning', signature: 'sig-from-model-a' },
        { type: 'text', text: 'answer' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
  ];
}

/** An unsigned `thinking` block, i.e. a replayed `reasoning_content`. */
function messagesWithUnsignedThinking() {
  return [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'deepseek reasoning' },
        { type: 'text', text: 'answer' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
  ];
}

/** An unsigned `thinking` block opening an open tool-use cycle. */
function messagesWithUnsignedToolCycle() {
  return [
    { role: 'user', content: [{ type: 'text', text: 'run a search' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'deepseek reasoning' },
        { type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'x' } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
    },
  ];
}

describe('Dispatcher Failover', () => {
  beforeEach(async () => {
    fetchMock.mockClear();
    setConfigForTesting(makeConfig());
    await CooldownManager.getInstance().clearCooldown();
  });

  afterEach(async () => {
    await CooldownManager.getInstance().clearCooldown();
  });

  test('single target, success on first try', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest());
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(meta?.finalAttemptProvider).toBe('p1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('multiple targets, success on first try', async () => {
    setConfigForTesting(makeConfig({ targetCount: 3 }));
    fetchMock.mockImplementation(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest());
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(meta?.finalAttemptProvider).toBe('p1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock as any).mock.calls[0]?.[0])).toContain('p1.example.com');
  });

  test('multiple targets, failover on retryable failure', async () => {
    setConfigForTesting(makeConfig({ targetCount: 3 }));
    fetchMock
      .mockImplementationOnce(async () => errorResponse(500, 'upstream boom'))
      .mockImplementationOnce(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest());
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    expect(meta?.finalAttemptProvider).toBe('p2');
    expect(JSON.parse(meta?.allAttemptedProviders || '[]')).toEqual(['p1/model-1', 'p2/model-2']);
  });

  test('multiple targets, all fail (exhaustion)', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(async () => errorResponse(500, 'first failed'))
      .mockImplementationOnce(async () => errorResponse(503, 'second failed'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      // T6: the client-visible message now carries each attempt's own HTTP
      // status code (500 from p1, 503 from p2) instead of a bare provider list.
      expect(error.message).toContain('p1/model-1 (500), p2/model-2 (503)');
      expect(error.routingContext?.attemptCount).toBe(2);
    }
  });

  test('non-retryable 400 does NOT failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => errorResponse(400, 'bad request'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      expect(error.routingContext?.attemptCount).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('malformed upstream JSON records raw body in failure context', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    const invalidJson = '{"broken": ';
    fetchMock.mockImplementation(
      async () =>
        new Response(invalidJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch({ ...makeChatRequest(), requestId: 'req-malformed-json' });
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain(invalidJson.trim());
      expect(error.routingContext?.attemptCount).toBe(1);
      expect(error.routingContext?.rawResponseText).toBe(invalidJson);
      expect(error.routingContext?.providerResponse).toBe(invalidJson);

      const retryHistory = JSON.parse(error.routingContext?.retryHistory || '[]');
      expect(retryHistory).toHaveLength(1);
      expect(retryHistory[0]?.reason).toContain('{"broken":');
    }
  });

  test('large upstream validation bodies are not echoed into client-facing error messages', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    const largeValidationDetails = 'invalid input '.repeat(25_000);
    const providerBody = JSON.stringify({
      error: {
        message: 'Invalid Responses API request',
        code: 'invalid_prompt',
      },
      metadata: {
        raw: largeValidationDetails,
      },
    });

    fetchMock.mockImplementation(
      async () =>
        new Response(providerBody, {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      expect(error.message).toContain('Invalid Responses API request');
      expect(error.message).not.toContain(largeValidationDetails);
      expect(error.message.length).toBeLessThan(650);
      expect(error.routingContext?.providerResponse).toContain('Invalid Responses API request');
      expect(error.routingContext?.providerResponse).toContain('[truncated after');
      expect(error.routingContext?.providerResponse.length).toBeLessThan(
        MAX_PROVIDER_ERROR_BODY_BYTES + 128
      );
      expect(error.routingContext?.providerResponse).not.toContain(largeValidationDetails);

      const retryHistory = JSON.parse(error.routingContext?.retryHistory || '[]');
      expect(retryHistory.length).toBeGreaterThanOrEqual(1);
      expect(
        retryHistory.every((attempt: any) =>
          attempt.reason.includes('Invalid Responses API request')
        )
      ).toBe(true);
    }
  });

  test('large upstream error messages are capped consistently', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    const largeProviderMessage = `Invalid Responses API request ${'invalid input '.repeat(25_000)}`;
    const providerBody = JSON.stringify({
      error: {
        message: largeProviderMessage,
        code: 'invalid_prompt',
      },
    });

    fetchMock.mockImplementation(
      async () =>
        new Response(providerBody, {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('Invalid Responses API request');
      expect(error.message).toContain('[truncated');
      expect(error.message).not.toContain(largeProviderMessage);
      expect(error.message.length).toBeLessThan(650);
      expect(error.routingContext?.providerResponse).toContain('[truncated after');
      expect(error.routingContext?.providerResponse.length).toBeLessThan(
        MAX_PROVIDER_ERROR_BODY_BYTES + 128
      );
      expect(error.routingContext?.providerResponse).not.toContain(largeProviderMessage);

      const retryHistory = JSON.parse(error.routingContext?.retryHistory || '[]');
      expect(retryHistory.length).toBeGreaterThanOrEqual(1);
      expect(
        retryHistory.every(
          (attempt: any) =>
            attempt.reason.includes('Invalid Responses API request') &&
            attempt.reason.includes('[truncated') &&
            attempt.reason.length < 550
        )
      ).toBe(true);
    }
  });

  test('non-retryable 422 does NOT failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => errorResponse(422, 'unprocessable'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      expect(error.routingContext?.attemptCount).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('retryable 500 DOES failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(async () => errorResponse(500, 'retryable'))
      .mockImplementationOnce(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest());
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    expect(meta?.finalAttemptProvider).toBe('p2');
  });

  test('network error ECONNREFUSED DOES failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(async () => {
        const err: any = new Error('connect ECONNREFUSED 127.0.0.1:443');
        err.code = 'ECONNREFUSED';
        throw err;
      })
      .mockImplementationOnce(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest());
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    expect(meta?.finalAttemptProvider).toBe('p2');
  });

  test('streaming success on first try', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: hello\\n\\n'));
        controller.close();
      },
    });

    fetchMock.mockImplementation(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
    );

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest(true));
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(response.stream).toBeDefined();
  });

  test('streaming failover before first byte', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));

    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const err: any = new Error('connect ECONNREFUSED stream');
        err.code = 'ECONNREFUSED';
        controller.error(err);
      },
    });

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: recovered\\n\\n'));
        controller.close();
      },
    });

    fetchMock
      .mockImplementationOnce(
        async () =>
          new Response(failingStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
      )
      .mockImplementationOnce(
        async () =>
          new Response(okStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
      );

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequest(true));
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    expect(meta?.finalAttemptProvider).toBe('p2');
    expect(response.stream).toBeDefined();
  });

  describe('Responses lifecycle prelude with stall detection', () => {
    const encoder = new TextEncoder();
    const sse = (type: string, body: object) =>
      encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
    // Padded so the prelude alone satisfies ttfbBytes.
    const created = sse('response.created', {
      response: { id: `resp_${'x'.repeat(200)}`, status: 'queued' },
    });
    const okStream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: recovered\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    const stallConfig = () =>
      ({ ...makeConfig({ targetCount: 2 }), stall: { ttfbSeconds: 0.05, ttfbBytes: 100 } }) as any;

    test('fails over when the first target sends a prelude then response.failed', async () => {
      setConfigForTesting(stallConfig());
      const failed = sse('response.failed', {
        response: {
          status: 'failed',
          error: { code: 'no_available_provider', message: 'No one started answering.' },
        },
      });
      let sent = 0;
      const upstream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const frames = [created, failed];
            if (sent < frames.length) controller.enqueue(frames[sent++]!);
            else controller.close();
          },
        },
        { highWaterMark: 0 }
      );
      fetchMock
        .mockImplementationOnce(
          async () =>
            new Response(upstream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
        )
        .mockImplementationOnce(async () => okStream());

      const response = await new Dispatcher().dispatch(makeChatRequest(true));
      const meta = (response as any).plexus;

      expect(meta?.attemptCount).toBe(2);
      expect(meta?.finalAttemptProvider).toBe('p2');
    });

    test('fails over through the attempt path when a prelude is followed by silence', async () => {
      setConfigForTesting(stallConfig());
      const silent = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(created);
        },
        // Never resolves: the upstream goes quiet after the prelude.
        pull: () => new Promise<void>(() => {}),
      });
      fetchMock
        .mockImplementationOnce(
          async () =>
            new Response(silent, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
        )
        .mockImplementationOnce(async () => okStream());

      const response = await new Dispatcher().dispatch(makeChatRequest(true));
      const meta = (response as any).plexus;

      expect(meta?.attemptCount).toBe(2);
      expect(meta?.finalAttemptProvider).toBe('p2');
    });
  });

  test('no failover when disabled in config', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2, failoverEnabled: false }));
    fetchMock.mockImplementation(async () => errorResponse(500, 'should not retry'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      expect(error.routingContext?.attemptCount).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('same-target retry: strips a named unsupported parameter and retries instead of failing over', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(400, 'Unsupported parameter: safety_identifier')
      )
      .mockImplementationOnce(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeChatRequestWithUnsupportedParams());
    const meta = (response as any).plexus;

    // Single configured target — a second fetch call can only mean the
    // SAME target was retried after stripping the offending field, not a
    // failover to a different provider (there isn't one).
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(meta?.finalAttemptProvider).toBe('p1');

    // The field was ACTUALLY removed from the retried payload, not just a
    // retry regardless of outcome.
    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    expect(retriedBody.safety_identifier).toBeUndefined();

    // The strip warn is the only operator-visible trace that the outbound
    // payload was modified mid-request — it must name both the target
    // (provider/model) and the exact param that was removed.
    const paramStripWarn = mockLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('rejected unsupported parameter'));
    expect(paramStripWarn).toBeDefined();
    expect(paramStripWarn).toContain('p1/model-1');
    expect(paramStripWarn).toContain("'safety_identifier'");
  });

  test('same-target retry: strips a named unknown parameter and retries instead of failing over', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(400, "Unknown parameter: 'reasoning.enabled'")
      )
      .mockImplementationOnce(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      reasoning: { effort: 'high', enabled: false },
      originalBody: {
        model: 'test-alias',
        messages: [{ role: 'user', content: 'hello' }],
        reasoning: { effort: 'high', enabled: false },
      },
    });

    expect((response as any).plexus?.finalAttemptProvider).toBe('p1');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    expect(retriedBody.reasoning).toEqual({ effort: 'high' });
  });

  test('same-target retry: gives up after the retry bound and fails normally when the upstream keeps naming a NEW unsupported param', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(400, 'Unsupported parameter: safety_identifier')
      )
      .mockImplementationOnce(async () =>
        errorResponse(400, "Unsupported parameter: 'prompt_cache_key'")
      )
      .mockImplementationOnce(async () =>
        errorResponse(400, "Unsupported parameter: 'reasoning.summary'")
      );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequestWithUnsupportedParams());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    // 1 initial attempt + 2 bounded strip-retries = 3 fetch calls, then give
    // up rather than stripping a 3rd distinct param.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('same-target retry: a prototype-pollution attempt (__proto__.toString) is rejected — no retry, global state intact', async () => {
    // A malicious/compromised upstream can name ANY dotted string via the
    // "Unsupported parameter: X" 400 body (matchUnsupportedParameter's regex
    // captures dots and underscores). This proves the reactive strip-and-retry
    // path cannot be turned into a prototype-pollution gadget: the attempt
    // must be rejected (no field actually removed), so the call site must NOT
    // resend the identical payload — single target, single fetch call.
    const originalToString = Object.prototype.toString;
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () =>
      errorResponse(400, "Unsupported parameter: '__proto__.toString'")
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    // No retry happened: deleteDottedPath rejected the dangerous path, so
    // nothing was actually stripped, so the call site must not resend an
    // identical payload to the same target. A single configured target with
    // failover on but a non-retryable 400 means exactly one fetch call.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The actual attack: prove global state survived, not just that dispatch
    // failed for some other reason.
    expect(Object.prototype.toString).toBe(originalToString);
    expect(typeof Object.prototype.toString).toBe('function');
    expect({}.toString()).toBe('[object Object]');
  });

  test('same-target retry: refuses to strip the whole `messages` field — no strip, no retry', async () => {
    // Deleting the entire conversation wholesale guarantees a malformed
    // request, so the structural guard must refuse: exactly one fetch (no
    // same-target retry with a messages-less payload), then normal failure.
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () => errorResponse(400, 'Unsupported parameter: messages'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('same-target retry: bracket notation (messages[0].name) strips only that element field and retries with the conversation intact', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(400, "Unsupported parameter: 'messages[0].name'")
      )
      .mockImplementationOnce(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      model: 'test-alias',
      messages: [{ role: 'user', content: 'hello' }],
      incomingApiType: 'chat',
      stream: false,
      originalBody: {
        model: 'test-alias',
        messages: [{ role: 'user', content: 'hello', name: 'bob!' }],
      },
    } as any);
    const meta = (response as any).plexus;

    // Single configured target — the second fetch is a same-target retry.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(meta?.finalAttemptProvider).toBe('p1');

    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    // The delete landed on the array ELEMENT's field (bracket segments
    // normalized to canonical indices) — the old truncating matcher instead
    // deleted `messages` wholesale from the retry payload.
    expect(Array.isArray(retriedBody.messages)).toBe(true);
    expect(retriedBody.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });

  test('same-target retry: a no-op strip (named field not actually present) does not retry', async () => {
    // The upstream names a field that plainly isn't in the outbound payload
    // at all — deleteDottedPath finds nothing to remove. Retrying here would
    // just resend the exact same payload and get the exact same 400 again;
    // the call site must respect the `deleted` return value and skip the retry.
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () =>
      errorResponse(400, 'Unsupported parameter: totally_fake_field_xyz')
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('same-target retry: stops immediately (no infinite loop) when the upstream keeps naming the SAME unsupported param', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () =>
      errorResponse(400, 'Unsupported parameter: safety_identifier')
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequestWithUnsupportedParams());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    // First 400 strips safety_identifier and retries; the second 400 names
    // the SAME already-stripped param, so the loop stops there instead of
    // spinning until the retry bound is exhausted.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('same-target retry: strips an unsupported thinking.display value and retries', async () => {
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(400, 'unsupported `thinking.display` value `updates`')
      )
      .mockImplementationOnce(async () => successMessagesResponse('model-1'));

    const dispatcher = new Dispatcher();
    const request = makeMessagesRequest([{ role: 'user', content: 'hi' }], {
      thinking: { type: 'adaptive', display: 'updates' },
    });
    const response = await dispatcher.dispatch(request);

    expect((response as any).plexus?.finalAttemptProvider).toBe('p1');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const retriedBody = sentJsonBody(1);
    expect(retriedBody.thinking).toEqual({ type: 'adaptive' });
    // The rejection is value-level: only the unsupported display is removed.
    expect(retriedBody.model).toBe('model-1');

    // Copy-on-write: the caller's original body keeps its requested value.
    expect(request.originalBody.thinking.display).toBe('updates');
  });

  test('same-target retry: satisfies strict tool schemas by dropping every optional property', async () => {
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () =>
        errorResponse(
          400,
          "'required' is required to be supplied and to be an array including every key in " +
            "properties. Missing 'max_results'."
        )
      )
      .mockImplementationOnce(async () => successMessagesResponse('model-1'));

    const readTool = {
      name: 'Read',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' }, offset: { type: 'number' } },
        required: ['file_path'],
      },
    };
    const toolSearch = {
      name: 'ToolSearch',
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string' }, max_results: { type: 'number', default: 5 } },
        required: ['query'],
        additionalProperties: false,
      },
    };

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(
      makeMessagesRequest([{ role: 'user', content: 'hi' }], { tools: [readTool, toolSearch] })
    );

    expect((response as any).plexus?.finalAttemptProvider).toBe('p1');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    expect(sentJsonBody(1).tools).toEqual([
      {
        name: 'Read',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
      {
        name: 'ToolSearch',
        input_schema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    ]);
  });

  test('same-target retry: strips stale thinking-block signatures and retries instead of failing over', async () => {
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () => thinkingSignatureErrorResponse())
      .mockImplementationOnce(async () => successMessagesResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeMessagesRequest(messagesWithStaleThinking()));
    const meta = (response as any).plexus;

    // Single configured target — a second fetch call can only mean the SAME
    // target was retried after stripping the stale thinking blocks, not a
    // failover to a different provider (there isn't one).
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(meta?.finalAttemptProvider).toBe('p1');

    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    expect(Array.isArray(retriedBody.messages)).toBe(true);
    for (const message of retriedBody.messages) {
      const content = Array.isArray(message.content) ? message.content : [];
      expect(
        content.some(
          (block: any) => block.type === 'thinking' || block.type === 'redacted_thinking'
        )
      ).toBe(false);
    }
    // Non-thinking content survives the strip.
    expect(retriedBody.messages[1].content).toEqual([{ type: 'text', text: 'answer' }]);

    // The strip warn is the only operator-visible trace that conversation
    // content was modified mid-request — it must name the target
    // (provider/model) and how many thinking blocks were stripped (the
    // fixture carries exactly one).
    const signatureStripWarn = mockLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('stale thinking-block'));
    expect(signatureStripWarn).toBeDefined();
    expect(signatureStripWarn).toContain('p1/model-1');
    expect(signatureStripWarn).toContain('stripped 1 thinking block(s)');
  });

  test('same-target retry: repairs a gateway that 400s on the MISSING signature too', async () => {
    // Third leg of the repair. `makeAnthropicMessagesConfig` is a plain
    // Messages-speaking proxy (p1.example.com), so the proactive
    // `drop_unsigned_thinking` adapter is NOT injected and the client body is
    // forwarded verbatim, unsigned block and all. The upstream still enforces
    // Anthropic's rule, so the reactive matcher has to recognize the
    // missing-signature wording as well as the stale one.
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () => missingSignatureErrorResponse())
      .mockImplementationOnce(async () => successMessagesResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(makeMessagesRequest(messagesWithUnsignedThinking()));
    const meta = (response as any).plexus;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(meta?.finalAttemptProvider).toBe('p1');

    // The verbatim first attempt carried the unsigned block (proof the adapter
    // was not injected on this non-Anthropic host)...
    const firstBody = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body as string);
    expect(firstBody.messages[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'deepseek reasoning',
    });

    // ...and the bounded retry stripped it instead of failing over.
    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    expect(retriedBody.messages[1].content).toEqual([{ type: 'text', text: 'answer' }]);

    const stripWarn = mockLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('stale thinking-block'));
    expect(stripWarn).toContain('stripped 1 thinking block(s)');
  });
  test('same-target retry: an open tool-use cycle on a strict gateway also drops the thinking config', async () => {
    // Same non-Anthropic proxy as above, but the unsigned block opens an
    // open tool-use cycle under manual extended thinking. Stripping the
    // block alone would leave the assistant turn opening on `tool_use`,
    // which the gateway would reject again for the thinking mode — so the
    // retry must also remove the request-level thinking config.
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock
      .mockImplementationOnce(async () => missingSignatureErrorResponse())
      .mockImplementationOnce(async () => successMessagesResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch(
      makeMessagesRequest(messagesWithUnsignedToolCycle(), {
        thinking: { type: 'enabled', budget_tokens: 4096 },
        output_config: { effort: 'high' },
      })
    );
    const meta = (response as any).plexus;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(meta?.finalAttemptProvider).toBe('p1');

    const firstBody = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body as string);
    expect(firstBody.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    expect(firstBody.messages[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'deepseek reasoning',
    });

    const retriedBody = JSON.parse((fetchMock.mock.calls[1] as any[])[1].body as string);
    expect(retriedBody.thinking).toBeUndefined();
    expect(retriedBody.output_config).toBeUndefined();
    expect(retriedBody.messages[1].content).toEqual([
      { type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'x' } },
    ]);
    expect(retriedBody.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
    ]);

    const stripWarn = mockLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('stale thinking-block'));
    expect(stripWarn).toContain('stripped 1 thinking block(s)');
    expect(stripWarn).toContain('removed the request thinking config');
  });

  test('same-target retry: gives up after the one-shot thinking-signature retry bound and fails normally when the signature error persists', async () => {
    setConfigForTesting(makeAnthropicMessagesConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(async () => thinkingSignatureErrorResponse());

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeMessagesRequest(messagesWithStaleThinking()));
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
    }

    // 1 initial attempt + exactly 1 bounded signature strip-retry = 2 fetch
    // calls, then give up rather than looping forever on a persistent error.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('embeddings failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(async () => errorResponse(500, 'embeddings failed on p1'))
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              object: 'list',
              data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
              model: 'model-2',
              usage: { prompt_tokens: 2, total_tokens: 2 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      );

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatchEmbeddings({
      model: 'test-alias',
      input: 'hello',
      originalBody: { input: 'hello' },
    } as any);
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    expect(meta?.finalAttemptProvider).toBe('p2');
    expect(response.data?.[0]?.embedding).toEqual([0.1, 0.2]);
  });

  test('non-retryable 413 (Payload Too Large) does NOT failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => errorResponse(413, 'payload too large'));

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch(makeChatRequest());
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.message).toContain('All targets failed');
      expect(error.routingContext?.attemptCount).toBe(1);
      expect(error.routingContext?.statusCode).toBe(413);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('413 error does NOT trigger cooldown', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => errorResponse(413, 'payload too large'));

    const dispatcher = new Dispatcher();
    const cm = CooldownManager.getInstance();

    // Clear any existing cooldowns
    await cm.clearCooldown();

    try {
      await dispatcher.dispatch(makeChatRequest());
    } catch (error: any) {
      // Expected to fail
    }

    // Provider should NOT be on cooldown after 413
    const cooldowns = cm.getCooldowns();
    expect(cooldowns).toHaveLength(0);
  });

  describe('cooldown accounting for HTTP failover', () => {
    const NOW = new Date('2026-01-01T00:00:00Z');
    const INITIAL_COOLDOWN_MS = 120_000;

    beforeEach(() => {
      setSystemTime(NOW);
      const config = makeConfig();
      config.failover.retryableStatusCodes.push(403, 413);
      config.cooldown = { initialMinutes: 2, maxMinutes: 300 };
      setConfigForTesting(config);
    });

    afterEach(() => {
      setSystemTime();
    });

    function failFirstTarget(status: number, retryAfter?: string, success?: () => Response) {
      fetchMock.mockImplementation(async (url: unknown) => {
        if (String(url).includes('p2.example.com')) {
          return success?.() ?? successChatResponse('model-2');
        }
        const response = errorResponse(status, 'upstream refused');
        if (retryAfter !== undefined) response.headers.set('retry-after', retryAfter);
        return response;
      });
    }

    function expectFirstTargetCooldown(consecutiveFailures: number, timeRemainingMs: number) {
      const cooldowns = CooldownManager.getInstance().getCooldowns();
      expect(cooldowns).toHaveLength(1);
      expect(cooldowns[0]).toMatchObject({
        provider: 'p1',
        model: 'model-1',
        consecutiveFailures,
        timeRemainingMs,
      });
    }

    test.each([
      ['403 delta-seconds', 403, '46', 46_000],
      ['403 HTTP-date', 403, 'Thu, 01 Jan 2026 00:00:46 GMT', 46_000],
      ['403 without a header', 403, undefined, INITIAL_COOLDOWN_MS],
      ['403 invalid header', 403, 'soon', INITIAL_COOLDOWN_MS],
      ['403 number with trailing text', 403, '1 minute', INITIAL_COOLDOWN_MS],
      ['403 negative seconds', 403, '-46', INITIAL_COOLDOWN_MS],
      ['403 ISO date', 403, '2026-01-01T00:00:46Z', 46_000],
      ['429 number with trailing text', 429, '1 minute', INITIAL_COOLDOWN_MS],
      ['403 expired HTTP-date', 403, 'Wed, 31 Dec 2025 23:59:00 GMT', INITIAL_COOLDOWN_MS],
      ['429 delta-seconds', 429, '46', 46_000],
      ['503 delta-seconds', 503, '46', 46_000],
      ['500 ignores the header', 500, '46', INITIAL_COOLDOWN_MS],
    ])('counts one failure: %s', async (_name, status, retryAfter, expectedMs) => {
      failFirstTarget(status, retryAfter);

      const response = await new Dispatcher().dispatch(makeChatRequest());

      expect((response as any).plexus?.finalAttemptProvider).toBe('p2');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expectFirstTargetCooldown(1, expectedMs);
    });

    test('counts one failure when no other target is available', async () => {
      const config = makeConfig({ targetCount: 1 });
      config.cooldown = { initialMinutes: 2, maxMinutes: 300 };
      setConfigForTesting(config);
      failFirstTarget(403, '46');

      await expect(new Dispatcher().dispatch(makeChatRequest())).rejects.toThrow();

      expectFirstTargetCooldown(1, 46_000);
    });

    test('a separate failed attempt advances backoff', async () => {
      failFirstTarget(403);
      const dispatcher = new Dispatcher();
      await dispatcher.dispatch(makeChatRequest());
      setSystemTime(new Date(NOW.getTime() + INITIAL_COOLDOWN_MS + 1));

      await dispatcher.dispatch(makeChatRequest());

      expect(fetchMock).toHaveBeenCalledTimes(4);
      expectFirstTargetCooldown(2, 2 * INITIAL_COOLDOWN_MS);
    });

    test('a retryable caller error fails over without a cooldown', async () => {
      failFirstTarget(413, '46');

      const response = await new Dispatcher().dispatch(makeChatRequest());

      expect((response as any).plexus?.finalAttemptProvider).toBe('p2');
      expect(CooldownManager.getInstance().getCooldowns()).toHaveLength(0);
    });

    test.each([
      [
        'embeddings',
        () => Response.json({ object: 'list', data: [], model: 'model-2', usage: {} }),
        (dispatcher: Dispatcher) =>
          dispatcher.dispatchEmbeddings({
            model: 'test-alias',
            input: 'hello',
            originalBody: { input: 'hello' },
          } as any),
      ],
      [
        'transcriptions',
        () => Response.json({ text: 'hello' }),
        (dispatcher: Dispatcher) =>
          dispatcher.dispatchTranscription({
            model: 'test-alias',
            file: Buffer.from('audio'),
            filename: 'audio.mp3',
            mimeType: 'audio/mpeg',
          } as any),
      ],
      [
        'speech',
        () => new Response('audio'),
        (dispatcher: Dispatcher) =>
          dispatcher.dispatchSpeech({ model: 'test-alias', input: 'hello', voice: 'alloy' } as any),
      ],
    ])('counts one failure for %s', async (_name, success, dispatch) => {
      failFirstTarget(403, '46', success);

      const response = await dispatch(new Dispatcher());

      expect((response as any).plexus?.finalAttemptProvider).toBe('p2');
      expectFirstTargetCooldown(1, 46_000);
    });
  });

  test.each([
    ['dedicated', 'p2', 'p1'],
    ['new-client', 'p1', 'p2'],
  ])(
    'never sends %s to a forbidden sticky pick or failover target',
    async (name, expected, forbidden) => {
      const config = makeConfig();
      config.providers.p2.allowedKeys = ['dedicated'];
      config.models['test-alias'].sticky_session = true;
      setConfigForTesting(config);
      const sticky = StickySessionManager.getInstance();
      sticky.set(
        'test-alias',
        'chat',
        'r:reservation',
        forbidden,
        forbidden === 'p1' ? 'model-1' : 'model-2'
      );
      const request = {
        ...makeChatRequest(),
        previousResponseId: 'reservation',
        metadata: {
          plexus_metadata: {
            inferenceKeyName: name,
            plexus_key_policy: name === 'dedicated' ? { allowedProviders: ['p2'] } : undefined,
          },
        },
      };
      fetchMock.mockImplementation(async () => errorResponse(503, 'unavailable'));
      try {
        const dispatcher = new Dispatcher();
        await expect(dispatcher.dispatch(request)).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toContain(`${expected}.example.com`);
        spyOn(CooldownManager.getInstance(), 'filterHealthyTargets').mockImplementation(
          async (targets) => targets.filter((t) => t.provider !== expected)
        );
        await expect(dispatcher.dispatch(request)).rejects.toThrow('No healthy target');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        sticky.clear();
        await CooldownManager.getInstance().clearCooldown();
      }
    }
  );

  test.each(['test-alias', 'direct/test-alias/default', 'direct/p1/model-1'])(
    'denies %s before fetch when no inference key is allowed',
    async (model) => {
      const config = makeConfig({ targetCount: 1 });
      config.providers.p1.allowedKeys = [];
      setConfigForTesting(config);
      await expect(
        new Dispatcher().dispatch({
          ...makeChatRequest(),
          model,
          metadata: { plexus_metadata: { inferenceKeyName: 'dedicated' } },
        })
      ).rejects.toMatchObject({ routingContext: { statusCode: 403 } });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  test('provider allowlist filters candidates before dispatch', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      metadata: {
        plexus_metadata: {
          plexus_key_policy: {
            allowedProviders: ['p2'],
          },
        },
      },
    });
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(meta?.finalAttemptProvider).toBe('p2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock as any).mock.calls[0]?.[0])).toContain('p2.example.com');
  });

  test('model allowlist blocks disallowed aliases with 403 before fetch', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));

    const dispatcher = new Dispatcher();

    await expect(
      dispatcher.dispatch({
        ...makeChatRequest(),
        metadata: {
          plexus_metadata: {
            plexus_key_policy: {
              allowedModels: ['other-alias'],
            },
          },
        },
      })
    ).rejects.toMatchObject({
      message: "Key is not allowed to access model 'test-alias' for chat",
      routingContext: {
        statusCode: 403,
        errorType: 'access_denied',
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  test('provider denylist filters out excluded providers', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => successChatResponse('model-1'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      metadata: {
        plexus_metadata: {
          plexus_key_policy: {
            excludedProviders: ['p1'],
          },
        },
      },
    });
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(meta?.finalAttemptProvider).toBe('p2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock as any).mock.calls[0]?.[0])).toContain('p2.example.com');
  });

  test('model denylist blocks excluded aliases with 403 before fetch', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));

    const dispatcher = new Dispatcher();

    await expect(
      dispatcher.dispatch({
        ...makeChatRequest(),
        metadata: {
          plexus_metadata: {
            plexus_key_policy: {
              excludedModels: ['test-alias'],
            },
          },
        },
      })
    ).rejects.toMatchObject({
      message: "Key is not allowed to access model 'test-alias' for chat",
      routingContext: {
        statusCode: 403,
        errorType: 'access_denied',
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  test('excluded models take precedence over allowed models for the same entry', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));

    const dispatcher = new Dispatcher();

    // If a model is in both allowed AND excluded lists, excluded wins
    await expect(
      dispatcher.dispatch({
        ...makeChatRequest(),
        metadata: {
          plexus_metadata: {
            plexus_key_policy: {
              allowedModels: ['test-alias'],
              excludedModels: ['test-alias'],
            },
          },
        },
      })
    ).rejects.toMatchObject({
      routingContext: {
        statusCode: 403,
        errorType: 'access_denied',
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  test('excluded providers filter out candidates, then allowed providers further restrict', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock.mockImplementation(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      metadata: {
        plexus_metadata: {
          plexus_key_policy: {
            excludedProviders: ['p1'],
            allowedProviders: ['p2'],
          },
        },
      },
    });
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(1);
    expect(meta?.finalAttemptProvider).toBe('p2');
  });

  test('provider error captures all upstream response headers in routing context', async () => {
    setConfigForTesting(makeConfig({ targetCount: 1 }));
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { message: 'boom' } }), {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'x-request-id': 'provider-req-123',
            'X-Custom-Header': 'custom-value',
          },
        })
    );

    const dispatcher = new Dispatcher();

    try {
      await dispatcher.dispatch({ ...makeChatRequest(), requestId: 'req-headers-test' });
      throw new Error('expected dispatch to fail');
    } catch (error: any) {
      expect(error.routingContext?.providerResponseHeaders).toBeDefined();
      expect(error.routingContext?.providerResponseHeaders['x-request-id']).toBe(
        'provider-req-123'
      );
      expect(error.routingContext?.providerResponseHeaders['x-custom-header']).toBe('custom-value');
      expect(error.routingContext?.providerResponseHeaders['content-type']).toBe(
        'application/json'
      );
    }
  });

  test('retry history includes provider response headers on failed attempts', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ error: { message: 'first boom' } }), {
            status: 500,
            headers: { 'x-request-id': 'first-req-id' },
          })
      )
      .mockImplementationOnce(async () => successChatResponse('model-2'));

    const dispatcher = new Dispatcher();
    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      requestId: 'req-retry-hist',
    });
    const meta = (response as any).plexus;
    const retryHistory = JSON.parse(meta?.retryHistory || '[]');

    expect(retryHistory).toHaveLength(2);
    expect(retryHistory[0]?.status).toBe('failed');
    expect(retryHistory[0]?.providerResponseHeaders?.['x-request-id']).toBe('first-req-id');
    expect(retryHistory[1]?.status).toBe('success');
  });

  test('intermediate failures are saved during failover', async () => {
    setConfigForTesting(makeConfig({ targetCount: 2 }));
    fetchMock
      .mockImplementationOnce(async () => errorResponse(500, 'first failed'))
      .mockImplementationOnce(async () => successChatResponse('model-2'));

    const saveErrorSpy = mock();
    const dispatcher = new Dispatcher();
    dispatcher.setUsageStorage({
      saveError: saveErrorSpy,
      recordFailedAttempt: mock(),
      recordSuccessfulAttempt: mock(),
      emitUpdatedAsync: mock(),
    } as any);

    const response = await dispatcher.dispatch({
      ...makeChatRequest(),
      requestId: 'req-intermediate',
    });
    const meta = (response as any).plexus;

    expect(meta?.attemptCount).toBe(2);
    // One call for the intermediate failure, one in the route handler doesn't happen
    // here because dispatch succeeded overall.
    expect(saveErrorSpy).toHaveBeenCalledTimes(1);
    const [savedRequestId, savedError, savedDetails] = saveErrorSpy.mock.calls[0] as any[];
    expect(savedRequestId).toBe('req-intermediate');
    expect(savedError?.routingContext?.statusCode).toBe(500);
    expect(savedDetails?.apiType).toBe('chat');
  });
});
