import { describe, expect, it, jest, mock, test } from 'bun:test';

import { advanceTimersByTimeAsync, registerSpy } from '../../../../test/test-utils';
import type { UnifiedChatRequest } from '../../../types/unified';
import type { StallConfig } from '../../inspectors/stall-inspector';
import { OAuthAuthManager } from '../../oauth/oauth-auth-manager';
import type { RouteResult } from '../../routing/router';
import { isRetryableOAuthError, isRetryableStatus } from '../failover-policy';
import type { RequestManagerHost } from '../request-manager';
import { NATIVE_OAUTH_STASH } from '../request-payload-builder';
import {
  deriveProbeStallConfig,
  executeStandardAttempt,
  type StandardAttemptContext,
} from '../standard-attempt-request';

function makeStallConfig(overrides: Partial<StallConfig> = {}): StallConfig {
  return {
    ttfbMs: 5000,
    ttfbBytes: 1024,
    minBytesPerSecond: null,
    windowMs: 1000,
    gracePeriodMs: 0,
    ...overrides,
  };
}

describe('deriveProbeStallConfig', () => {
  it('returns the pristine config unchanged when no fetch time has elapsed', () => {
    const pristine = makeStallConfig({ ttfbMs: 5000 });
    expect(deriveProbeStallConfig(pristine, 0)).toEqual(pristine);
  });

  it('nulls out ttfbMs once elapsed time meets or exceeds the full budget', () => {
    const pristine = makeStallConfig({ ttfbMs: 5000 });
    expect(deriveProbeStallConfig(pristine, 5000)).toEqual({ ...pristine, ttfbMs: null });
    expect(deriveProbeStallConfig(pristine, 6000)).toEqual({ ...pristine, ttfbMs: null });
  });

  it('reduces ttfbMs by the elapsed time for a partial budget', () => {
    const pristine = makeStallConfig({ ttfbMs: 5000 });
    expect(deriveProbeStallConfig(pristine, 4900)).toEqual({ ...pristine, ttfbMs: 100 });
  });

  it('passes a null/undefined pristine config through unchanged', () => {
    expect(deriveProbeStallConfig(null, 1000)).toBeNull();
    expect(deriveProbeStallConfig(undefined, 1000)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Dispatch-level seam: `host.probeStreamingStart` is the injected "probe
// config receiver" — executeStandardAttempt calls it exactly once, after the
// same-target strip-and-retry while(true) loop breaks, with whatever
// `effectiveStallConfig` the FINAL iteration computed. That makes it the
// only clean spy-able point to prove which ttfbMs budget a given iteration
// actually derived from (there is no host method that observes the *armed*
// per-iteration TTFB timer directly — it's a local `setTimeout`, not passed
// through the host).
// ---------------------------------------------------------------------------

function makeRoute(): RouteResult {
  return { provider: 'p1', model: 'model-1', config: {} as any } as RouteResult;
}

function makeStreamingRequest(): UnifiedChatRequest {
  return {
    requestId: 'req-1',
    model: 'model-1',
    messages: [{ role: 'user', content: 'hi' } as any],
    stream: true,
    incomingApiType: 'chat',
  };
}

function makeHost(overrides: Partial<RequestManagerHost> = {}): RequestManagerHost {
  return {
    appendFailureAttempt: mock(),
    appendSkippedAttempt: mock(),
    appendSuccessAttempt: mock(),
    attachAttemptMetadata: mock(),
    buildAllTargetsFailedError: mock(() => new Error('all targets failed')),
    buildCancelledError: mock(() => new Error('cancelled')),
    buildRequestUrl: mock(() => 'https://example.test/v1/chat/completions'),
    buildTimeoutError: mock(() => new Error('timeout')),
    createAttemptTimeout: mock(),
    dispatchImageGenerations: mock(async () => ({}) as any),
    emitRoutingUpdate: mock(),
    executeProviderRequest: mock(),
    formatFailureReason: mock((error: any) => error?.message ?? 'error'),
    getUsageStorage: mock(() => undefined),
    handleNonStreamingResponse: mock(async () => ({}) as any),
    handleProviderError: mock(),
    handleStreamingResponse: mock(() => ({}) as any),
    isPiAiRoute: mock(() => false),
    isRetryableNetworkError: mock(() => false),
    isRetryableStatus: mock(() => false),
    probeStreamingStart: mock(),
    recordAttemptMetric: mock(async () => {}),
    recordStickySession: mock(),
    saveIntermediateError: mock(),
    selectTargetApiType: mock(() => ({ selectionReason: 'test' })),
    setupHeaders: mock(() => ({})),
    transformRequestPayload: mock(async () => ({ payload: {}, bypassTransformation: false })),
    ...overrides,
  };
}

describe('executeStandardAttempt — per-fetch TTFB budget reset', () => {
  it("gives a same-target strip-and-retry attempt the full pristine TTFB budget instead of the previous attempt's reduced one", async () => {
    const dateSpy = registerSpy(Date, 'now');
    // Sequence matches the exact Date.now() read sites for this scenario:
    // iter1 dispatchStartTime, iter1 post-fetch (fetchElapsed calc), iter2
    // dispatchStartTime, iter2 post-fetch (fetchElapsed calc). The strip
    // path taken between iter1 and iter2 doesn't call Date.now() itself, and
    // the synthetic probeStreamingStart failure below short-circuits the
    // function before any later (CooldownManager-driven) Date.now() calls.
    dateSpy
      .mockReturnValueOnce(1_000_000) // iter1 dispatchStartTime
      .mockReturnValueOnce(1_004_900) // iter1 post-fetch => fetchElapsed 4900ms (near the 5000ms budget)
      .mockReturnValueOnce(2_000_000) // iter2 dispatchStartTime
      .mockReturnValueOnce(2_000_050); // iter2 post-fetch => fetchElapsed 50ms

    const badRequestResponse = new Response(
      JSON.stringify({ error: { message: "Unsupported parameter: 'safety_identifier'" } }),
      { status: 400 }
    );
    const okResponse = new Response(null, { status: 200 });

    const executeProviderRequest = mock()
      .mockResolvedValueOnce(badRequestResponse)
      .mockResolvedValueOnce(okResponse);

    const probeStopError = new Error('test-stop-after-probe');
    const probeStreamingStart = mock().mockResolvedValue({
      ok: false,
      streamStarted: true,
      error: probeStopError,
    });

    const host = makeHost({ executeProviderRequest, probeStreamingStart });
    const route = makeRoute();
    const request = makeStreamingRequest();

    // originalBody-less payload carrying the exact field the synthetic 400
    // names, so planUnsupportedParamStrip's paired deleteDottedPath actually
    // removes something (`deleted: true`) — otherwise the strip is refused
    // and the loop falls through to normal failover instead of retrying the
    // same target, which is the scenario this test needs.
    const providerPayload = { model: 'model-1', safety_identifier: 'abc' };

    const context: StandardAttemptContext = {
      host,
      providerPayload,
      request,
      requestWithTargetModel: request,
      route,
      targetApiType: 'chat',
      transformer: { name: 'test-transformer' },
      bypassTransformation: false,
      adapters: [],
      stallConfig: makeStallConfig({ ttfbMs: 5000 }),
      attemptTimeout: {
        signal: new AbortController().signal,
        isTimedOut: () => false,
        cleanup: mock(),
      },
      failoverEnabled: true,
      hasNextTarget: true,
      retryableStatusCodes: [500, 502, 503],
      retryableErrors: [],
      retryHistory: [],
      attemptedProviders: [],
      sessionKey: null,
      release: mock(),
    };

    await expect(executeStandardAttempt(context)).rejects.toThrow('test-stop-after-probe');

    // Same target dispatched twice: the initial attempt, then the
    // strip-and-retry after the 400.
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
    expect(probeStreamingStart).toHaveBeenCalledTimes(1);

    const [, receivedStallConfig] = probeStreamingStart.mock.calls[0]!;
    // Pristine ttfbMs is 5000ms. Iteration 2's own fetch took 50ms (per the
    // Date.now() sequence above), so a correctly-reset budget leaves
    // 4950ms for the probe. Before the fix, iteration 2 inherited
    // iteration 1's already-reduced ttfbMs (100ms, left over from a
    // 4900ms first fetch against the same 5000ms budget) and derived only
    // 50ms from THAT — starving the probe of nearly its whole budget.
    expect(receivedStallConfig.ttfbMs).toBe(4950);
  });
});

describe('executeStandardAttempt — auto fast-mode beta', () => {
  function makeFastModeContext(
    host: RequestManagerHost,
    providerPayload: any
  ): StandardAttemptContext {
    const request: UnifiedChatRequest = {
      requestId: 'req-1',
      model: 'model-1',
      messages: [{ role: 'user', content: 'hi' } as any],
      stream: false,
      incomingApiType: 'messages',
    };
    return {
      host,
      providerPayload,
      request,
      requestWithTargetModel: request,
      route: makeRoute(),
      targetApiType: 'messages',
      transformer: { name: 'test-transformer' },
      bypassTransformation: false,
      adapters: [],
      stallConfig: null,
      attemptTimeout: {
        signal: new AbortController().signal,
        isTimedOut: () => false,
        cleanup: mock(),
      },
      failoverEnabled: true,
      hasNextTarget: true,
      retryableStatusCodes: [500, 502, 503],
      retryableErrors: [],
      retryHistory: [],
      attemptedProviders: [],
      sessionKey: null,
      release: mock(),
    };
  }

  it('drops the auto fast-mode beta when a strip-and-retry removes speed, keeping client betas', async () => {
    const speed400 = new Response(
      JSON.stringify({ error: { message: "Unsupported parameter: 'speed'" } }),
      { status: 400 }
    );
    const ok = new Response('{"id":"msg_1"}', { status: 200 });
    const executeProviderRequest = mock().mockResolvedValueOnce(speed400).mockResolvedValueOnce(ok);
    const handleNonStreamingResponse = mock(async () => ({ content: 'ok' }) as any);
    const setupHeaders = mock(() => ({ 'anthropic-beta': 'client-beta' }));
    const host = makeHost({
      executeProviderRequest,
      handleNonStreamingResponse,
      setupHeaders,
    });

    const result = await executeStandardAttempt(
      makeFastModeContext(host, { model: 'model-1', speed: 'fast' })
    );
    expect(result.outcome).toBe('success');
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);

    // Initial attempt: speed fast implies the auto beta alongside the client's.
    const firstHeaders = executeProviderRequest.mock.calls[0]![1] as Record<string, string>;
    expect(firstHeaders['anthropic-beta']).toContain('client-beta');
    expect(firstHeaders['anthropic-beta']).toContain('fast-mode-2026-02-01');

    // After `speed` was stripped, the auto beta must not linger; client beta stays.
    const secondHeaders = executeProviderRequest.mock.calls[1]![1] as Record<string, string>;
    expect(secondHeaders['anthropic-beta']).toContain('client-beta');
    expect(secondHeaders['anthropic-beta']).not.toContain('fast-mode-2026-02-01');
  });
});

describe('executeStandardAttempt — thinking-signature strip-and-retry', () => {
  const signature400Body = JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'messages.3.content.0: Invalid `signature` in `thinking` block',
    },
  });

  function makeNonStreamingRequest(): UnifiedChatRequest {
    return {
      requestId: 'req-1',
      model: 'model-1',
      messages: [{ role: 'user', content: 'hi' } as any],
      stream: false,
      incomingApiType: 'chat',
    };
  }

  function makeContext(
    host: RequestManagerHost,
    providerPayload: any,
    overrides: Partial<StandardAttemptContext> = {}
  ): StandardAttemptContext {
    const request = makeNonStreamingRequest();
    return {
      host,
      providerPayload,
      request,
      requestWithTargetModel: request,
      route: makeRoute(),
      targetApiType: 'messages',
      transformer: { name: 'test-transformer' },
      bypassTransformation: false,
      adapters: [],
      stallConfig: null,
      attemptTimeout: {
        signal: new AbortController().signal,
        isTimedOut: () => false,
        cleanup: mock(),
      },
      failoverEnabled: true,
      hasNextTarget: true,
      retryableStatusCodes: [500, 502, 503],
      retryableErrors: [],
      retryHistory: [],
      attemptedProviders: [],
      sessionKey: null,
      release: mock(),
      ...overrides,
    };
  }

  it('does not retry the same target when a signature-matching 400 hits a payload with no thinking blocks (single fetch, normal failover)', async () => {
    // Fresh Response per call: a Response body is single-read, so a shared
    // instance would throw on a second (buggy) fetch's .text() and mask the
    // real assertion failure.
    const executeProviderRequest = mock(
      async () => new Response(signature400Body, { status: 400 })
    );
    const handleProviderError = mock(async () => {
      throw new Error('HTTP 400: invalid signature');
    });
    const isRetryableStatus = mock(() => true);
    const host = makeHost({ executeProviderRequest, handleProviderError, isRetryableStatus });

    // The known false-positive shape: an OpenAI-chat-format payload also has
    // a `messages` array (so the structural Anthropic-payload check matches)
    // but carries NO thinking blocks — a strip would remove zero blocks and
    // a retry would resend a byte-identical request.
    const providerPayload = {
      model: 'model-1',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const snapshot = structuredClone(providerPayload);

    const result = await executeStandardAttempt(makeContext(host, providerPayload));

    // Normal failover proceeds (retry outcome hands control back to the
    // caller's next-target loop)...
    expect(result.outcome).toBe('retry');
    // ...but the SAME target was fetched exactly once: the zero-block strip
    // must not burn a same-target retry on an identical payload.
    expect(executeProviderRequest).toHaveBeenCalledTimes(1);
    // Nothing was stripped, so the payload is untouched.
    expect(providerPayload).toEqual(snapshot);
  });

  it('strips thinking blocks copy-on-write on a genuine signature 400: original payload object never mutated, retried payload stripped', async () => {
    const executeProviderRequest = mock()
      .mockImplementationOnce(async () => new Response(signature400Body, { status: 400 }))
      .mockImplementationOnce(async () => new Response('{"id":"msg_1"}', { status: 200 }));
    const handleNonStreamingResponse = mock(async () => ({ content: 'ok' }) as any);
    const host = makeHost({ executeProviderRequest, handleNonStreamingResponse });

    const providerPayload = {
      model: 'model-1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'stale', signature: 'sig-a' },
            { type: 'text', text: 'answer' },
          ],
        },
      ],
    };
    const snapshot = structuredClone(providerPayload);

    const result = await executeStandardAttempt(makeContext(host, providerPayload));

    expect(result.outcome).toBe('success');
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);

    // First fetch sent the original payload object...
    expect(executeProviderRequest.mock.calls[0]![2]).toBe(providerPayload);
    // ...the same-target retry sent a NEW payload with the blocks stripped...
    const retriedPayload = executeProviderRequest.mock.calls[1]![2];
    expect(retriedPayload).not.toBe(providerPayload);
    expect(retriedPayload.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    ]);
    // ...and the ORIGINAL payload (which can share `messages` with the
    // long-lived request) was never mutated in place.
    expect(providerPayload).toEqual(snapshot);
  });

  it.each(['responses', 'responses:lite'])(
    'retries %s after removing encrypted reasoning and detaching dependent outputs',
    async (targetApiType) => {
      const errorBody = JSON.stringify({
        error: {
          message:
            'The encrypted content for item rs_1a0ccd22a0a3e5d2032f537e25630d84 could not be verified. Reason: Encrypted content could not be decrypted or parsed.',
        },
      });
      const executeProviderRequest = mock()
        .mockImplementationOnce(async () => new Response(errorBody, { status: 400 }))
        .mockImplementationOnce(async () => new Response('{"id":"resp_1"}', { status: 200 }));
      const host = makeHost({
        executeProviderRequest,
        handleNonStreamingResponse: mock(async () => ({
          id: 'resp_1',
          model: 'model-1',
          content: 'ok',
        })),
      });
      const shellCall = {
        type: 'shell_call',
        call_id: 'call_4',
        action: { commands: ['echo hello'] },
      };
      const shellResult = {
        type: 'shell_call_output',
        call_id: 'call_4',
        output: [{ stdout: 'hello', stderr: '', outcome: { type: 'exit', exit_code: 0 } }],
      };
      const patchCall = {
        type: 'apply_patch_call',
        call_id: 'call_5',
        operation: { type: 'create_file', path: 'hello.txt', diff: '+hello' },
        status: 'completed',
      };
      const patchResult = {
        type: 'apply_patch_call_output',
        call_id: 'call_5',
        status: 'completed',
        output: 'created hello.txt',
      };
      const providerPayload = {
        model: 'model-1',
        input: [
          { type: 'message', role: 'user', content: 'hi' },
          {
            type: 'reasoning',
            id: 'rs_1a0ccd22a0a3e5d2032f537e25630d84',
            encrypted_content: 'old',
          },
          { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}' },
          { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: 'result' },
          { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_2', name: 'edit', input: 'text' },
          { type: 'custom_tool_call_output', id: 'cto_1', call_id: 'call_2', output: 'edited' },
          {
            type: 'tool_search_call',
            id: 'ts_1',
            call_id: 'call_3',
            arguments: {},
            execution: 'client',
          },
          { type: 'tool_search_output', id: 'tso_1', call_id: 'call_3', tools: [] },
          { ...shellCall, id: 'sh_1' },
          { ...shellResult, id: 'sho_1' },
          { ...patchCall, id: 'ap_1' },
          { ...patchResult, id: 'apo_1' },
          { type: 'message', id: 'msg_1', role: 'assistant', content: 'answer' },
          { type: 'reasoning', id: 'rs_2', encrypted_content: 'also-old' },
          { type: 'reasoning', id: 'rs_3', summary: [] },
        ],
      };
      const snapshot = structuredClone(providerPayload);

      const result = await executeStandardAttempt(
        makeContext(host, providerPayload, { targetApiType })
      );

      expect(result.outcome).toBe('success');
      expect(executeProviderRequest).toHaveBeenCalledTimes(2);
      expect(executeProviderRequest.mock.calls[1]![2].input).toEqual([
        snapshot.input[0],
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result' },
        { type: 'custom_tool_call', call_id: 'call_2', name: 'edit', input: 'text' },
        { type: 'custom_tool_call_output', call_id: 'call_2', output: 'edited' },
        { type: 'tool_search_call', call_id: 'call_3', arguments: {}, execution: 'client' },
        { type: 'tool_search_output', call_id: 'call_3', tools: [] },
        shellCall,
        shellResult,
        patchCall,
        patchResult,
        { type: 'message', role: 'assistant', content: 'answer' },
        snapshot.input.at(-1),
      ]);
      expect(providerPayload).toEqual(snapshot);
    }
  );

  it('removes long encrypted histories in one retry', async () => {
    const message = 'The encrypted content for item rs_1 could not be verified.';
    const executeProviderRequest = mock()
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
      )
      .mockImplementationOnce(async () => new Response('{"id":"resp_1"}', { status: 200 }));
    const host = makeHost({
      executeProviderRequest,
      handleNonStreamingResponse: mock(async () => ({
        id: 'resp_1',
        model: 'model-1',
        content: 'ok',
      })),
    });
    const input = Array.from({ length: 12 }, (_, i) => [
      { type: 'reasoning', id: `rs_${i + 1}`, encrypted_content: 'old' },
      {
        type: 'function_call',
        id: `fc_${i + 1}`,
        call_id: `call_${i + 1}`,
        name: 'a',
        arguments: '{}',
      },
    ]).flat();
    const result = await executeStandardAttempt(
      makeContext(host, { model: 'model-1', input }, { targetApiType: 'responses' })
    );
    expect(result.outcome).toBe('success');
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
    expect(executeProviderRequest.mock.calls[1]![2].input).toEqual(
      Array.from({ length: 12 }, (_, i) => ({
        type: 'function_call',
        call_id: `call_${i + 1}`,
        name: 'a',
        arguments: '{}',
      }))
    );
  });

  it('does not retry when history replays encrypted reasoning previously rejected by that target', async () => {
    const route = makeRoute();
    const message = 'The encrypted content for item rs_1 could not be verified.';
    const payload = {
      model: 'model-1',
      input: [
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'old' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    };
    const firstFetch = mock()
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
      )
      .mockImplementationOnce(async () => new Response('{"id":"resp_1"}', { status: 200 }));
    const firstResult = await executeStandardAttempt(
      makeContext(
        makeHost({
          executeProviderRequest: firstFetch,
          handleNonStreamingResponse: mock(async () => ({
            id: 'resp_1',
            model: 'model-1',
            content: 'ok',
          })),
        }),
        payload,
        { targetApiType: 'responses', route }
      )
    );
    expect(firstResult.outcome).toBe('success');
    expect(firstFetch).toHaveBeenCalledTimes(2);

    const secondFetch = mock().mockImplementation(
      async () => new Response('{"id":"resp_2"}', { status: 200 })
    );
    const secondResult = await executeStandardAttempt(
      makeContext(
        makeHost({
          executeProviderRequest: secondFetch,
          handleNonStreamingResponse: mock(async () => ({
            id: 'resp_2',
            model: 'model-1',
            content: 'ok',
          })),
        }),
        structuredClone(payload),
        { targetApiType: 'responses', route }
      )
    );

    expect(secondResult.outcome).toBe('success');
    expect(secondFetch).toHaveBeenCalledTimes(1);
    expect(secondFetch.mock.calls[0]![2].input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
    ]);
  });

  it('preserves item references and refuses to retry dependent built-ins requiring IDs', async () => {
    const message = 'The encrypted content for item rs_1 could not be verified.';
    const executeProviderRequest = mock(
      async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
    );
    const host = makeHost({
      executeProviderRequest,
      handleProviderError: mock(async () => {
        throw new Error('HTTP 400');
      }),
      isRetryableStatus: mock(() => true),
    });
    const input = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'old' },
      { type: 'item_reference', id: 'msg_1' },
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
    ];
    const snapshot = structuredClone(input);
    const result = await executeStandardAttempt(
      makeContext(host, { model: 'model-1', input }, { targetApiType: 'responses' })
    );
    expect(result.outcome).toBe('retry');
    expect(executeProviderRequest).toHaveBeenCalledTimes(1);
    expect(input).toEqual(snapshot);
  });

  it.each([
    ['responses', 'The encrypted content for item rs_1 could not be verified.', []],
    [
      'responses',
      'The encrypted content for item rs_1 could not be verified.',
      [{ type: 'reasoning', id: 'rs_other', encrypted_content: 'valid' }],
    ],
    [
      'chat',
      'The encrypted content for item rs_1 could not be verified.',
      [{ type: 'reasoning', encrypted_content: 'old' }],
    ],
    [
      'responses',
      'The encrypted content for item rs_1 is missing.',
      [{ type: 'reasoning', encrypted_content: 'old' }],
    ],
  ])(
    'does not retry unrelated or unchanged payloads (%s)',
    async (targetApiType, message, input) => {
      const executeProviderRequest = mock(
        async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
      );
      const host = makeHost({
        executeProviderRequest,
        handleProviderError: mock(async () => {
          throw new Error('HTTP 400');
        }),
        isRetryableStatus: mock(() => true),
      });

      const result = await executeStandardAttempt(
        makeContext(host, { model: 'model-1', input }, { targetApiType })
      );
      expect(result.outcome).toBe('retry');
      expect(executeProviderRequest).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves item references while detaching optional output IDs', async () => {
    const message = 'The encrypted content for item rs_1 could not be verified.';
    const executeProviderRequest = mock()
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
      )
      .mockImplementationOnce(async () => new Response('{"id":"resp_1"}', { status: 200 }));
    const host = makeHost({
      executeProviderRequest,
      handleNonStreamingResponse: mock(async () => ({
        id: 'resp_1',
        model: 'model-1',
        content: 'ok',
      })),
    });
    const input = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'old' },
      { type: 'item_reference', id: 'msg_1' },
      { type: 'tool_search_call', id: 'ts_1', arguments: {}, execution: 'client' },
    ];
    const result = await executeStandardAttempt(
      makeContext(host, { model: 'model-1', input }, { targetApiType: 'responses' })
    );
    expect(result.outcome).toBe('success');
    expect(executeProviderRequest.mock.calls[1]![2].input).toEqual([
      input[1],
      { type: 'tool_search_call', arguments: {}, execution: 'client' },
    ]);
  });

  it('bounds encrypted reasoning recovery when the retried request is also rejected', async () => {
    const message = 'The encrypted content for item rs_1 could not be verified.';
    const executeProviderRequest = mock(
      async () => new Response(JSON.stringify({ error: { message } }), { status: 400 })
    );
    const host = makeHost({
      executeProviderRequest,
      handleProviderError: mock(async () => {
        throw new Error('HTTP 400');
      }),
      isRetryableStatus: mock(() => true),
    });
    const result = await executeStandardAttempt(
      makeContext(
        host,
        {
          model: 'model-1',
          input: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'old' }],
        },
        { targetApiType: 'responses' }
      )
    );
    expect(result.outcome).toBe('retry');
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
  });

  it('clears the requested tier when a strip retry removes service_tier and the final attempt fails terminally', async () => {
    const stripBody = JSON.stringify({
      error: { message: 'Unsupported parameter: service_tier' },
    });
    const executeProviderRequest = mock().mockImplementation(
      async () => new Response(stripBody, { status: 400 })
    );
    const handleProviderError = mock(async () => {
      throw new Error('HTTP 400: unsupported parameter');
    });
    const host = makeHost({ executeProviderRequest, handleProviderError });

    const providerPayload = { model: 'model-1', service_tier: 'flex' };
    const context = makeContext(host, providerPayload, {
      targetApiType: 'chat',
      hasNextTarget: false,
    });

    await expect(executeStandardAttempt(context)).rejects.toMatchObject({
      routingContext: { requestedServiceTier: null, requestedServiceTierRaw: null },
    });

    // Initial attempt sent service_tier; the same-target strip retry did not.
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
    expect(executeProviderRequest.mock.calls[0]![2]).toHaveProperty('service_tier', 'flex');
    expect(executeProviderRequest.mock.calls[1]![2]).not.toHaveProperty('service_tier');
    // The original payload was never mutated by the copy-on-write strip.
    expect(providerPayload).toEqual({ model: 'model-1', service_tier: 'flex' });
  });

  it('retries on early stream error from probeStreamingStart', async () => {
    const executeProviderRequest = mock(
      async () =>
        new Response('data: {"error":{"code":429,"message":"Rate limit"}}\n\n', { status: 200 })
    );
    const streamError = new Error('openai/gpt-5.6-luna is temporarily rate-limited upstream');
    (streamError as any).isStreamError = true;
    (streamError as any).statusCode = 429;
    (streamError as any).cooldownDuration = 30000;

    const probeStreamingStart = mock().mockResolvedValue({
      ok: false,
      error: streamError,
      streamStarted: false,
    });
    const host = makeHost({ executeProviderRequest, probeStreamingStart });

    const request = makeStreamingRequest();
    const result = await executeStandardAttempt(
      makeContext(host, {}, { request, requestWithTargetModel: request, targetApiType: 'chat' })
    );
    expect(result.outcome).toBe('retry');
    expect(host.appendFailureAttempt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      streamError,
      'chat',
      true,
      'model-1'
    );
  });

  it('reactively force-refreshes OAuth credentials and retries the same target on 401', async () => {
    const route: RouteResult = {
      provider: 'codexgo',
      model: 'gpt-5.6-luna',
      config: {
        api_base_url: 'oauth://',
        oauth_provider: 'openai-codex',
        oauth_account: 'codexgo',
      } as any,
    } as RouteResult;

    (route as any)[NATIVE_OAUTH_STASH] = {
      url: 'https://chatgpt.com/backend-api/codex/responses',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer old-token',
        'chatgpt-account-id': 'acct-old',
      },
      body: { model: 'gpt-5.6-luna' },
      reverseResponseFrame: (f: string) => f,
    };

    const authManager = OAuthAuthManager.getInstance();
    const accountClaims = Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-old' } })
    ).toString('base64url');
    const newToken = `header.${accountClaims}.signature`;
    const getApiKeySpy = registerSpy(authManager, 'getApiKey').mockResolvedValue(newToken);

    const executeProviderRequest = mock()
      .mockImplementationOnce(
        async () => new Response('{"error":{"code":"token_expired"}}', { status: 401 })
      )
      .mockImplementationOnce(async () => new Response('{"id":"resp_ok"}', { status: 200 }));
    const handleNonStreamingResponse = mock(async () => ({ content: 'success' }) as any);
    const handleProviderError = mock();
    const host = makeHost({
      executeProviderRequest,
      handleNonStreamingResponse,
      handleProviderError,
      buildRequestUrl: mock(() => (route as any)[NATIVE_OAUTH_STASH].url),
      setupHeaders: mock(() => ({ ...(route as any)[NATIVE_OAUTH_STASH].headers })),
    });

    const result = await executeStandardAttempt(
      makeContext(host, { model: 'gpt-5.6-luna' }, { route, targetApiType: 'responses' })
    );

    expect(result.outcome).toBe('success');
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
    expect(getApiKeySpy).toHaveBeenCalledWith('openai-codex', 'codexgo', {
      forceRefresh: true,
      signal: expect.anything(),
    });
    // First call sent old token
    expect(executeProviderRequest.mock.calls[0]![1].Authorization).toBe('Bearer old-token');
    // Second call sent new token
    expect(executeProviderRequest.mock.calls[1]![1].Authorization).toBe(`Bearer ${newToken}`);
    // Error handler was not called (no cooldown)
    expect(handleProviderError).not.toHaveBeenCalled();
  });

  it('bounds 401 retry to a single attempt and fails over if retry also returns 401', async () => {
    const route: RouteResult = {
      provider: 'codexgo',
      model: 'gpt-5.6-luna',
      config: {
        api_base_url: 'oauth://',
        oauth_provider: 'openai-codex',
        oauth_account: 'codexgo',
      } as any,
    } as RouteResult;

    (route as any)[NATIVE_OAUTH_STASH] = {
      url: 'https://chatgpt.com/backend-api/codex/responses',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer old-token',
      },
      body: { model: 'gpt-5.6-luna' },
      reverseResponseFrame: (f: string) => f,
    };

    const authManager = OAuthAuthManager.getInstance();
    registerSpy(authManager, 'getApiKey').mockResolvedValue('new-token');

    const executeProviderRequest = mock().mockImplementation(
      async () => new Response('{"error":{"code":"token_expired"}}', { status: 401 })
    );
    const handleProviderError = mock(async () => {
      throw new Error('HTTP 401: Unauthorized');
    });
    const host = makeHost({
      executeProviderRequest,
      handleProviderError,
      buildRequestUrl: mock(() => (route as any)[NATIVE_OAUTH_STASH].url),
      setupHeaders: mock(() => ({ ...(route as any)[NATIVE_OAUTH_STASH].headers })),
    });

    await expect(
      executeStandardAttempt(
        makeContext(host, { model: 'gpt-5.6-luna' }, { route, targetApiType: 'responses' })
      )
    ).rejects.toThrow('HTTP 401: Unauthorized');

    // Initial attempt + exactly 1 retry
    expect(executeProviderRequest).toHaveBeenCalledTimes(2);
    expect(handleProviderError).toHaveBeenCalledTimes(1);
  });

  it('does not attempt OAuth refresh on 401 for non-OAuth routes', async () => {
    const route: RouteResult = {
      provider: 'openai',
      model: 'gpt-4o',
      config: {
        api_base_url: 'https://api.openai.com/v1',
      } as any,
    } as RouteResult;

    const authManager = OAuthAuthManager.getInstance();
    const getApiKeySpy = registerSpy(authManager, 'getApiKey');

    const executeProviderRequest = mock().mockImplementationOnce(
      async () => new Response('{"error":"invalid_api_key"}', { status: 401 })
    );
    const handleProviderError = mock(async () => {
      throw new Error('HTTP 401: Invalid API key');
    });
    const host = makeHost({
      executeProviderRequest,
      handleProviderError,
    });

    await expect(
      executeStandardAttempt(
        makeContext(host, { model: 'gpt-4o' }, { route, targetApiType: 'chat' })
      )
    ).rejects.toThrow('HTTP 401: Invalid API key');

    expect(executeProviderRequest).toHaveBeenCalledTimes(1);
    expect(getApiKeySpy).not.toHaveBeenCalled();
    expect(handleProviderError).toHaveBeenCalledTimes(1);
  });
});

describe('executeStandardAttempt sticky expiration', () => {
  it.each([false, true])(
    'captures final retry payload and start time (stream=%s)',
    async (stream) => {
      const clock = registerSpy(Date, 'now').mockReturnValue(1_000);
      const executeProviderRequest = mock()
        .mockImplementationOnce(async () => {
          clock.mockReturnValue(10_000);
          return new Response(
            JSON.stringify({
              error: { message: "Unsupported parameter: 'prompt_cache_retention'" },
            }),
            { status: 400 }
          );
        })
        .mockImplementationOnce(async () => {
          clock.mockReturnValue(100_000);
          return new Response(null, { status: 200 });
        });
      const host = makeHost({
        executeProviderRequest,
        probeStreamingStart: mock(async (response) => ({ ok: true, response })),
        handleNonStreamingResponse: mock(async () => ({ content: 'ok' }) as any),
      });
      const request = { ...makeStreamingRequest(), stream };
      const route = makeRoute();
      const result = await executeStandardAttempt({
        host,
        providerPayload: { model: 'model-1', prompt_cache_retention: '24h' },
        request,
        requestWithTargetModel: request,
        route,
        targetApiType: 'chat',
        transformer: { name: 'test-transformer' },
        bypassTransformation: false,
        adapters: [],
        stallConfig: null,
        attemptTimeout: {
          signal: new AbortController().signal,
          isTimedOut: () => false,
          cleanup: mock(),
        },
        failoverEnabled: false,
        hasNextTarget: false,
        retryableStatusCodes: [],
        retryableErrors: [],
        retryHistory: [],
        attemptedProviders: [],
        sessionKey: 'session',
        release: mock(),
      });
      expect(result.outcome).toBe('success');
      expect(executeProviderRequest).toHaveBeenCalledTimes(2);
      expect(host.recordStickySession).toHaveBeenCalledTimes(1);
      expect(host.recordStickySession).toHaveBeenCalledWith('session', route, request, 310_000);
    }
  );
});

describe('executeStandardAttempt — provider identity on synthesized errors', () => {
  function makeContext(
    host: RequestManagerHost,
    overrides: Partial<StandardAttemptContext> = {}
  ): StandardAttemptContext {
    const request = makeStreamingRequest();
    return {
      host,
      providerPayload: { model: 'upstream-model' },
      request,
      requestWithTargetModel: request,
      route: makeRoute(),
      targetApiType: 'chat',
      transformer: { name: 'test-transformer' },
      bypassTransformation: false,
      adapters: [],
      stallConfig: null,
      attemptTimeout: {
        signal: new AbortController().signal,
        isTimedOut: () => false,
        cleanup: mock(),
      },
      failoverEnabled: false,
      hasNextTarget: false,
      retryableStatusCodes: [],
      retryableErrors: [],
      retryHistory: [],
      attemptedProviders: [],
      sessionKey: null,
      release: mock(),
      ...overrides,
    };
  }

  it('attaches provider info to a stream probe error while preserving its routing context', async () => {
    const probeError = Object.assign(new Error('Stream stalled: TTFB timeout — received 0 bytes'), {
      routingContext: {
        statusCode: 502,
        providerResponse: 'upstream body',
        cooldownTriggered: true,
      },
    });
    const host = makeHost({
      executeProviderRequest: mock(async () => new Response(null, { status: 200 })),
      probeStreamingStart: mock(async () => ({
        ok: false,
        streamStarted: false,
        error: probeError,
      })),
    });

    const thrown = await executeStandardAttempt(makeContext(host)).catch((error) => error);

    expect(thrown).toBe(probeError);
    expect(thrown.routingContext).toMatchObject({
      provider: 'p1',
      targetModel: 'model-1',
      upstreamModel: 'upstream-model',
      targetApiType: 'chat',
      url: 'https://example.test/v1/chat/completions',
      statusCode: 502,
      providerResponse: 'upstream body',
      cooldownTriggered: true,
    });
  });

  it('attaches provider info to a fetch-phase TTFB stall error', async () => {
    jest.useFakeTimers();
    try {
      const executeProviderRequest = mock(
        (
          _url: string,
          _headers: Record<string, string>,
          _payload: unknown,
          signal?: AbortSignal
        ) => {
          const { promise, reject } = Promise.withResolvers<Response>();
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          if (signal?.aborted) reject(signal.reason);
          return promise;
        }
      );
      const host = makeHost({ executeProviderRequest });
      const attempt = executeStandardAttempt(
        makeContext(host, { stallConfig: makeStallConfig({ ttfbMs: 50 }) })
      );
      const settled = attempt.then(
        () => null,
        (error) => error
      );

      await advanceTimersByTimeAsync(60);
      const thrown = await settled;

      expect(thrown?.message).toContain('Stream stalled: TTFB timeout');
      expect(thrown?.routingContext).toMatchObject({
        provider: 'p1',
        targetModel: 'model-1',
        upstreamModel: 'upstream-model',
        targetApiType: 'chat',
        url: 'https://example.test/v1/chat/completions',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('failover-policy 402 status code handling', () => {
  it('treats 402 Payment Required as retryable regardless of configured retryable status codes', () => {
    expect(isRetryableStatus(402, [])).toBe(true);
    expect(isRetryableStatus(402, [500, 502])).toBe(true);
    expect(isRetryableStatus(500, [500])).toBe(true);
    expect(isRetryableStatus(400, [500])).toBe(false);
  });

  it('treats 402 Payment Required as retryable for OAuth errors', () => {
    expect(isRetryableOAuthError({ status: 402, message: 'Low balance' })).toBe(true);
    expect(isRetryableOAuthError({ statusCode: 402, message: 'Payment required' })).toBe(true);
    expect(isRetryableOAuthError({ status: 429, message: 'Rate limit' })).toBe(true);
    expect(isRetryableOAuthError({ status: 401, message: 'Unauthorized' })).toBe(false);
  });
});
