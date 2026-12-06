import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn, test } from 'bun:test';
import { Readable } from 'node:stream';

import { FastifyReply, FastifyRequest } from 'fastify';

import { registerSpy } from '../../../test/test-utils';
import { TransformerFactory } from '../../services/dispatch/transformer-factory';
import { DebugManager } from '../../services/observability/debug-manager';
import { UsageStorageService } from '../../services/observability/usage-storage';
import { handleResponse } from '../../services/responses/response-handler';
import * as safeguards from '../../transformers/anthropic/synthetic-safeguards';
import { SYNTHETIC_SAFEGUARD_EXPLANATION } from '../../transformers/anthropic/synthetic-safeguards';
import { Transformer } from '../../types/transformer';
import { UnifiedChatResponse } from '../../types/unified';
import { UsageRecord } from '../../types/usage';
import { logger } from '../../utils/logger';

// Force the alias toggle on for the synthetic-safeguard regression test
// without depending on global config state; every other test in this file
// uses apiType 'chat' or omits `safeguards`, so the gate stays closed for them.
beforeEach(() => {
  const realToggle = safeguards.resolveSyntheticSafeguardToggle;
  spyOn(safeguards, 'resolveSyntheticSafeguardToggle').mockImplementation(
    (canonical?: string | null) =>
      (globalThis as { __forceSyntheticToggle?: boolean }).__forceSyntheticToggle ??
      realToggle(canonical)
  );
});

describe('handleResponse', () => {
  const originalAdminKey = process.env.ADMIN_KEY;

  const mockStorage = {
    saveRequest: mock(),
    saveError: mock(),
    updatePerformanceMetrics: mock(),
  } as unknown as UsageStorageService;

  const mockTransformer: Transformer = {
    name: 'test-transformer',
    defaultEndpoint: '/test',
    parseRequest: mock(),
    transformRequest: mock(),
    transformResponse: mock(),
    extractUsage: mock(),
    formatResponse: mock((r) => Promise.resolve({ formatted: true, ...r })),
  };

  const mockReply = {
    send: mock(function (this: any, data) {
      return this;
    }),
    header: mock(function (this: any) {
      return this;
    }),
    code: mock(function (this: any) {
      return this;
    }),
  } as unknown as FastifyReply;

  const mockRequest = {
    id: 'test-req-id',
  } as unknown as FastifyRequest;

  const getLastSentJson = () => {
    const raw = (mockReply.send as any).mock.calls.at(-1)?.[0];
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ADMIN_KEY = originalAdminKey;
  });

  afterEach(() => {
    if (originalAdminKey === undefined) {
      delete process.env.ADMIN_KEY;
    } else {
      process.env.ADMIN_KEY = originalAdminKey;
    }
  });

  test('should process non-streaming response correctly', async () => {
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-1',
      model: 'model-1',
      content: 'Hello',
      plexus: {
        provider: 'provider-1',
        model: 'model-orig',
        apiType: 'chat',
      },
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        total_tokens: 30,
        reasoning_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
      },
    };

    const usageRecord: Partial<UsageRecord> = {
      requestId: 'req-1',
    };

    await handleResponse(
      mockRequest,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'chat'
    );

    // Verify Usage Record updates
    expect(usageRecord.selectedModelName).toBe('model-orig');
    expect(usageRecord.provider).toBe('provider-1');
    expect(usageRecord.outgoingApiType).toBe('chat');
    expect(usageRecord.tokensInput).toBe(10);
    expect(usageRecord.tokensOutput).toBe(20);
    expect(usageRecord.responseStatus).toBe('success');

    // Verify Storage called
    expect(mockStorage.saveRequest).toHaveBeenCalled();

    // Verify send called with pre-serialized JSON response and single-pass byte accounting
    const rawSent = (mockReply.send as any).mock.calls.at(-1)?.[0];
    expect(typeof rawSent).toBe('string');
    expect(mockReply.header).toHaveBeenCalledWith(
      'Content-Type',
      'application/json; charset=utf-8'
    );
    expect(usageRecord.responseBytes).toBe(Buffer.byteLength(rawSent, 'utf8'));
    expect(usageRecord.semanticBytes).toBeUndefined();
    const result = JSON.parse(rawSent);
    expect(result.plexus).toBeUndefined();
    expect(result.formatted).toBe(true);
  });

  test('includes playground routing metadata only with a valid admin key', async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-playground',
      model: 'model-1',
      content: 'Hello',
      plexus: {
        provider: 'provider-1',
        model: 'model-orig',
        canonicalModel: 'model-canonical',
        apiType: 'chat',
        attemptCount: 2,
      },
    };
    const usageRecord: Partial<UsageRecord> = {
      requestId: 'req-playground',
    };
    const request = {
      headers: {
        'x-plexus-playground': 'true',
        'x-admin-key': 'correct-admin-key',
      },
    } as unknown as FastifyRequest;

    await handleResponse(
      request,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'chat'
    );

    const result = getLastSentJson();
    expect(result.plexus).toEqual({
      requestId: 'req-playground',
      provider: 'provider-1',
      model: 'model-orig',
      canonicalModel: 'model-canonical',
      apiType: 'chat',
      attemptCount: 2,
    });
  });

  test('does not include playground routing metadata without an admin key', async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-no-admin',
      model: 'model-1',
      content: 'Hello',
      plexus: {
        provider: 'provider-1',
        model: 'model-orig',
        apiType: 'chat',
      },
    };
    const usageRecord: Partial<UsageRecord> = {
      requestId: 'req-no-admin',
    };
    const request = {
      headers: {
        'x-plexus-playground': 'true',
      },
    } as unknown as FastifyRequest;

    await handleResponse(
      request,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'chat'
    );

    expect(getLastSentJson().plexus).toBeUndefined();
  });

  test('does not include playground routing metadata with the wrong admin key', async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-wrong-admin',
      model: 'model-1',
      content: 'Hello',
      plexus: {
        provider: 'provider-1',
        model: 'model-orig',
        apiType: 'chat',
      },
    };
    const usageRecord: Partial<UsageRecord> = {
      requestId: 'req-wrong-admin',
    };
    const request = {
      headers: {
        'x-plexus-playground': 'true',
        'x-admin-key': 'wrong-admin-key',
      },
    } as unknown as FastifyRequest;

    await handleResponse(
      request,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'chat'
    );

    expect(getLastSentJson().plexus).toBeUndefined();
  });

  test('should fallback to unifiedResponse.model if plexus.model missing', async () => {
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-2',
      model: 'fallback-model',
      content: 'Hi',
      plexus: {
        provider: 'provider-2',
      },
    };

    const usageRecord: Partial<UsageRecord> = {};

    await handleResponse(
      mockRequest,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'messages'
    );

    expect(usageRecord.selectedModelName).toBe('fallback-model');
    expect(usageRecord.provider).toBe('provider-2');
  });

  test('signals unary transient client errors without formatting a successful response', async () => {
    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-malformed',
      model: 'gemini-3.6-flash',
      content: null,
      plexus: {
        provider: 'google',
        model: 'gemini-3.6-flash',
        apiType: 'gemini',
      },
      usage: {
        input_tokens: 100,
        output_tokens: 12,
        total_tokens: 112,
        reasoning_tokens: 2,
        cached_tokens: 0,
        cache_creation_tokens: 0,
      },
      clientError: {
        statusCode: 503,
        code: 'MALFORMED_FUNCTION_CALL',
        message:
          'Upstream Gemini returned MALFORMED_FUNCTION_CALL — please retry your request. [503]',
      },
    };
    const usageRecord: Partial<UsageRecord> = { requestId: 'req-malformed' };
    const quotaEnforcer = {
      recordUsage: mock().mockResolvedValue(undefined),
    };

    await handleResponse(
      mockRequest,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'gemini',
      false,
      undefined,
      quotaEnforcer as any,
      'test-key'
    );

    expect(mockReply.code).toHaveBeenCalledWith(503);
    expect(mockReply.header).toHaveBeenCalledWith(
      'Content-Type',
      'application/json; charset=utf-8'
    );
    expect(getLastSentJson()).toEqual({
      error: {
        code: 503,
        status: 'UNAVAILABLE',
        message: expect.stringContaining('please retry your request'),
      },
    });
    expect(mockTransformer.formatResponse).not.toHaveBeenCalled();
    expect(usageRecord).toEqual(
      expect.objectContaining({
        responseStatus: 'error',
        finishReason: 'MALFORMED_FUNCTION_CALL',
        tokensInput: 100,
        tokensOutput: 12,
        tokensReasoning: 2,
      })
    );
    expect(quotaEnforcer.recordUsage).toHaveBeenCalledWith(
      'test-key',
      'google',
      'gemini-3.6-flash',
      expect.objectContaining({ tokensInput: 100, tokensOutput: 12, tokensReasoning: 2 })
    );
    expect(mockStorage.updatePerformanceMetrics).not.toHaveBeenCalled();
    expect(mockStorage.saveError).toHaveBeenCalledWith(
      'req-malformed',
      expect.any(Error),
      expect.objectContaining({
        code: 'MALFORMED_FUNCTION_CALL',
        clientSignaled: true,
      }),
      'test-key'
    );
  });

  test('restores global debug mode after a non-streaming response that needed token estimation', async () => {
    const debugManager = DebugManager.getInstance();
    debugManager.resetForTesting();
    debugManager.setEnabled(false);
    expect(debugManager.isEnabled()).toBe(false);

    const unifiedResponse: UnifiedChatResponse = {
      id: 'resp-estimate',
      model: 'model-1',
      content: 'Hello',
      plexus: {
        provider: 'provider-1',
        model: 'model-orig',
        apiType: 'chat',
      },
      // No usage block — this is what triggers estimateTokens upstream.
    };

    const usageRecord: Partial<UsageRecord> = {
      requestId: 'req-estimate',
    };

    await handleResponse(
      mockRequest,
      mockReply,
      unifiedResponse,
      mockTransformer,
      usageRecord,
      mockStorage,
      Date.now(),
      'chat',
      /* shouldEstimateTokens */ true
    );

    // Global debug mode must be restored to its prior (disabled) state once
    // the unary response has been handled — otherwise it stays stuck on for
    // every subsequent request until the process restarts.
    expect(debugManager.isEnabled()).toBe(false);
  });

  test('unary persistence failure preserves usage for the route error record and restores debug', async () => {
    const debugManager = DebugManager.getInstance();
    debugManager.resetForTesting();
    debugManager.setEnabled(false);
    const usageRecord: Partial<UsageRecord> = { requestId: 'req-storage-unary' };
    const error = new Error('response storage failed');
    const response: UnifiedChatResponse = {
      id: 'resp-storage-unary',
      model: 'model-1',
      content: 'Hello',
      usage: {
        input_tokens: 12,
        output_tokens: 7,
        total_tokens: 19,
        reasoning_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
      },
      plexus: { provider: 'provider-1', model: 'model-1', apiType: 'chat' },
    };

    await expect(
      handleResponse(
        mockRequest,
        mockReply,
        response,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'responses',
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          throw error;
        }
      )
    ).rejects.toBe(error);

    expect(usageRecord.tokensInput).toBe(12);
    expect(usageRecord.tokensOutput).toBe(7);
    expect(usageRecord.responseStatus).toBe('error');
    expect(mockStorage.saveRequest).not.toHaveBeenCalled();
    expect(mockReply.send).not.toHaveBeenCalled();
    expect(debugManager.isEnabled()).toBe(false);
  });

  test('stream persistence failure records provider usage once without delivering the terminal event', async () => {
    const debugManager = DebugManager.getInstance();
    debugManager.resetForTesting();
    debugManager.setEnabled(false);
    const usageRecord: Partial<UsageRecord> = { requestId: 'req-storage-stream' };
    const error = new Error('response storage failed');
    const terminal = {
      type: 'response.completed',
      response: {
        id: 'resp-storage-stream',
        status: 'completed',
        output: [],
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
      },
    };
    const bytes = new TextEncoder().encode(
      `event: response.completed\ndata: ${JSON.stringify(terminal)}\n\n`
    );
    const response: UnifiedChatResponse = {
      id: 'resp-storage-stream',
      model: 'model-1',
      content: null,
      bypassTransformation: true,
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      plexus: { provider: 'provider-1', model: 'model-1', apiType: 'responses' },
    };
    const storage = {
      saveRequest: mock(async () => {}),
      saveError: mock(),
      updatePerformanceMetrics: mock(async () => {}),
    } as unknown as UsageStorageService;
    const send = mock((stream: Readable) => stream);
    const reply = { ...mockReply, send } as unknown as FastifyReply;

    await handleResponse(
      mockRequest,
      reply,
      response,
      mockTransformer,
      usageRecord,
      storage,
      Date.now(),
      'responses',
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        throw error;
      }
    );
    const sent = send.mock.calls[0];
    if (!sent) throw new Error('Missing response stream');
    const stream = sent[0];
    const chunks: string[] = [];
    const { promise, resolve, reject } = Promise.withResolvers<Error>();
    stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
    stream.once('end', () => reject(new Error('stream unexpectedly completed')));
    stream.once('error', resolve);
    const streamError = await promise;
    expect(streamError).toBe(error);
    expect(chunks.join('')).not.toContain('response.completed');
    expect(usageRecord.tokensInput).toBe(12);
    expect(usageRecord.tokensOutput).toBe(7);
    expect(usageRecord.responseStatus).toBe('error');
    expect(storage.saveRequest).toHaveBeenCalledTimes(1);
    expect(debugManager.isEnabled()).toBe(false);
  });

  describe('Usage Mapping Regression Tests', () => {
    test('should correctly map all usage fields in non-streaming response', async () => {
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-3',
        model: 'model-3',
        content: 'Hello',
        usage: {
          input_tokens: 111,
          output_tokens: 222,
          total_tokens: 333,
          reasoning_tokens: 44,
          cached_tokens: 55,
          cache_creation_tokens: 66,
        },
      };

      const usageRecord: Partial<UsageRecord> = {};
      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      expect(usageRecord.tokensInput).toBe(111);
      expect(usageRecord.tokensOutput).toBe(222);
      expect(usageRecord.tokensReasoning).toBe(44);
      expect(usageRecord.tokensCached).toBe(55);
      expect(usageRecord.tokensCacheWrite).toBe(66);
      expect(mockStorage.saveRequest).toHaveBeenCalled();
    });
  });

  describe('streaming empty-completion detection (T5)', () => {
    // Fake transformer whose "provider" wire format is newline-delimited
    // JSON — each line IS already a UnifiedChatStreamChunk object. This
    // sidesteps any specific real provider SSE format so the test exercises
    // exactly the response-handler.ts seam under test (the tap inserted
    // between transformStream's output and formatStream's input), independent
    // of any one real transformer's implementation.
    function makeFakeStreamingTransformer(): Transformer {
      return {
        name: 'fake-stream-transformer',
        defaultEndpoint: '/test',
        parseRequest: mock(),
        transformRequest: mock(),
        transformResponse: mock(),
        extractUsage: mock(),
        formatResponse: mock(),
        transformStream(stream: ReadableStream): ReadableStream {
          const decoder = new TextDecoder();
          return new ReadableStream({
            async start(controller) {
              const reader = stream.getReader();
              let buffer = '';
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  buffer += decoder.decode(value, { stream: true });
                }
              } finally {
                reader.releaseLock();
              }
              for (const line of buffer.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                controller.enqueue(JSON.parse(trimmed));
              }
              controller.close();
            },
          });
        },
        formatStream(stream: ReadableStream): ReadableStream {
          const encoder = new TextEncoder();
          return new ReadableStream({
            async start(controller) {
              const reader = stream.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
              }
              controller.close();
            },
          });
        },
      };
    }

    function makeRawChunkStream(chunks: unknown[]): ReadableStream<Uint8Array> {
      const encoder = new TextEncoder();
      return new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`));
          }
          controller.close();
        },
      });
    }

    /** Drains a Node Readable to completion, the way reply.send(pipeline) would in production. */
    function drainNodeStream(stream: any): Promise<void> {
      return new Promise((resolve, reject) => {
        stream.on('data', () => {});
        stream.once('end', () => resolve());
        stream.once('error', reject);
      });
    }

    test('stream with zero visible deltas marks responseStatus="empty" and logs a warn', async () => {
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-empty-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          { id: 'c1', model: 'model-1', delta: {}, finish_reason: null },
          { id: 'c1', model: 'model-1', delta: {}, finish_reason: 'stop' },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-empty-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      // Let any pending microtasks (e.g. fire-and-forget saveRequest) settle.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('empty');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Empty completion (no visible output)')
      );
    });

    test('stream with visible content keeps responseStatus="success"', async () => {
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-content-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          { id: 'c1', model: 'model-1', delta: { content: 'Hello' }, finish_reason: null },
          { id: 'c1', model: 'model-1', delta: {}, finish_reason: 'stop' },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-content-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('success');
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Empty completion (no visible output)')
      );
    });

    test('stream with an error chunk (no content) marks responseStatus="error", not "empty"/"success"', async () => {
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-error-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          {
            id: 'c1',
            model: 'model-1',
            event: 'error',
            delta: {},
            error: { statusCode: 500, code: 'response_failed', message: 'boom' },
          },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-error-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Not 'empty' (would silently hide the failure) and not the initial
      // 'success' default — the error chunk must win over both.
      expect(usageRecord.responseStatus).toBe('error');
      // The hard failure must also land in the inference-errors log so it
      // surfaces instead of only reflecting on the usage record.
      expect(mockStorage.saveError).toHaveBeenCalledWith(
        'req-error-stream',
        expect.any(Error),
        expect.objectContaining({
          apiType: 'chat',
          provider: 'test-provider',
          code: 'response_failed',
          clientSignaled: true,
        }),
        undefined
      );
    });

    test('stream with visible content THEN an error chunk still marks responseStatus="error"', async () => {
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-content-then-error-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          { id: 'c1', model: 'model-1', delta: { content: 'Partial' }, finish_reason: null },
          {
            id: 'c1',
            model: 'model-1',
            event: 'error',
            delta: {},
            error: { statusCode: 500, code: 'response_failed', message: 'boom mid-stream' },
          },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-content-then-error-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('error');
      expect(mockStorage.saveError).toHaveBeenCalledWith(
        'req-content-then-error-stream',
        expect.any(Error),
        expect.objectContaining({ code: 'response_failed', clientSignaled: true }),
        undefined
      );
    });

    test('stream with content then an incomplete-as-length error chunk (finish_reason present) keeps responseStatus="success"', async () => {
      // "Ended incomplete" outcomes (Responses response.incomplete →
      // max_output_tokens/content_filter) deliberately travel the unified
      // error channel WITH a finish_reason and are rendered as a normal
      // finish for chat clients — a successful-if-truncated turn, not an
      // error. Only finish_reason-less error chunks (hard failures) may
      // stamp the usage record 'error'.
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-incomplete-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          { id: 'c1', model: 'model-1', delta: { content: 'Partial' }, finish_reason: null },
          {
            id: 'c1',
            model: 'model-1',
            event: 'error',
            delta: {},
            finish_reason: 'length',
            incomplete_details: { reason: 'max_output_tokens' },
            error: {
              statusCode: 500,
              code: 'max_output_tokens',
              message: 'Response ended incomplete: max_output_tokens',
            },
          },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-incomplete-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('success');
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Empty completion (no visible output)')
      );
      // A truncated-but-useful turn is not an inference error.
      expect(mockStorage.saveError).not.toHaveBeenCalled();
    });

    test('incomplete stream with ZERO visible output is recorded as an inference error, not "empty"', async () => {
      // An incomplete-as-length chunk that arrives before ANY visible output
      // means the upstream never actually answered (it "just stopped
      // responding") — a provider-side abort, not an ordinary empty turn.
      // Classifying it 'empty' or leaving it 'success' hides the failure
      // (no inference error, no capture-on-error trace, performance metrics
      // treated like a normal turn), so the flush upgrades it to 'error' and
      // saves an inference error carrying the incomplete reason.
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-incomplete-empty-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          {
            id: 'c1',
            model: 'model-1',
            event: 'error',
            delta: {},
            finish_reason: 'length',
            incomplete_details: { reason: 'max_output_tokens' },
            error: {
              statusCode: 500,
              code: 'max_output_tokens',
              message: 'Response ended incomplete: max_output_tokens',
            },
          },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-incomplete-empty-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('error');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Incomplete stream with no visible output (reason=max_output_tokens)'
        )
      );
      expect(mockStorage.saveError).toHaveBeenCalledWith(
        'req-incomplete-empty-stream',
        expect.any(Error),
        expect.objectContaining({
          apiType: 'chat',
          provider: 'test-provider',
          code: 'max_output_tokens',
          clientSignaled: true,
          incompleteDetails: { reason: 'max_output_tokens' },
        }),
        undefined
      );
    });

    test('incomplete stream with zero visible output and a content_filter reason records code "content_filter"', async () => {
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-incomplete-filter-empty-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          {
            id: 'c1',
            model: 'model-1',
            event: 'error',
            delta: {},
            finish_reason: 'content_filter',
            incomplete_details: { reason: 'content_filter' },
            error: {
              statusCode: 500,
              code: 'content_filter',
              message: 'Response ended incomplete: content_filter',
            },
          },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-incomplete-filter-empty-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('error');
      expect(mockStorage.saveError).toHaveBeenCalledWith(
        'req-incomplete-filter-empty-stream',
        expect.any(Error),
        expect.objectContaining({ code: 'content_filter', clientSignaled: true }),
        undefined
      );
    });

    test('a genuinely empty completion (clean stop, zero output) still records "empty" and no inference error', async () => {
      // The incomplete-upgrade must not swallow the plain empty-completion
      // case: when the stream simply ends with finish_reason 'stop' and no
      // terminal frame at all, there is nothing to blame the provider for.
      const fakeTransformer = makeFakeStreamingTransformer();
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-plain-empty-stream',
        model: 'model-1',
        content: null,
        stream: makeRawChunkStream([
          { id: 'c1', model: 'model-1', delta: {}, finish_reason: 'stop' },
        ]),
        plexus: {
          provider: 'test-provider',
          model: 'model-orig',
          apiType: 'chat',
        },
      };

      const usageRecord: Partial<UsageRecord> = {
        requestId: 'req-plain-empty-stream',
        canonicalModelName: 'test-alias',
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      await drainNodeStream(lastCall[0]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(usageRecord.responseStatus).toBe('empty');
      expect(mockStorage.saveError).not.toHaveBeenCalled();
    });
  });

  test('unary messages response gains synthetic safeguard_results when the alias toggle is on', async () => {
    (globalThis as { __forceSyntheticToggle?: boolean }).__forceSyntheticToggle = true;
    try {
      const messagesTransformer: Transformer = {
        ...mockTransformer,
        formatResponse: mock((r: UnifiedChatResponse) =>
          Promise.resolve({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'luna',
            content: [{ type: 'tool_use', id: 'toolu_x', name: 'Bash', input: {} }],
            stop_reason: 'tool_use',
          })
        ),
      };
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-synth',
        model: 'luna',
        content: null,
        tool_calls: [
          { id: 'toolu_x', type: 'function', function: { name: 'Bash', arguments: '{}' } },
        ],
        plexus: {
          provider: 'test-provider',
          model: 'gpt-5.6-luna',
          canonicalModel: 'luna-alias',
          apiType: 'responses',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-synth-unary' };
      const originalRequest = {
        model: 'luna-alias',
        messages: [{ role: 'user', content: 'hi' }],
        safeguards: [{ type: 'dangerous_tool_use', classifier_context: { v: 1 } }],
      };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        messagesTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'messages',
        false,
        originalRequest
      );

      const result = getLastSentJson();
      // Internal routing metadata must be stripped even though the gate needed it.
      expect(result.plexus).toBeUndefined();
      const verdict = result.safeguard_results?.[0]?.status?.tool_uses?.['toolu_x'];
      expect(verdict).toMatchObject({
        type: 'evaluated',
        outcome: 'not_flagged',
        explanation: SYNTHETIC_SAFEGUARD_EXPLANATION,
      });
    } finally {
      delete (globalThis as { __forceSyntheticToggle?: boolean }).__forceSyntheticToggle;
    }
  });

  describe('requestedModel echo (#1144)', () => {
    test('transform unary echoes the requested alias instead of the upstream slug', async () => {
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-unary',
        model: 'anthropic/claude-sonnet-5.5',
        content: 'ok',
        plexus: {
          provider: 'openrouter-s',
          model: 'anthropic/claude-sonnet-5.5',
          apiType: 'chat',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-unary' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const result = getLastSentJson();
      expect(result.model).toBe('claude-sonnet-5-5');
      expect(result.modelVersion).toBeUndefined();
      // Usage record still tracks the upstream slug.
      expect(usageRecord.selectedModelName).toBe('anthropic/claude-sonnet-5.5');
      expect(usageRecord.upstreamModel).toBe('anthropic/claude-sonnet-5.5');
    });

    test('transform streaming echoes the requested alias in every chunk', async () => {
      const fakeTransformer = {
        name: 'echo-stream-transformer',
        defaultEndpoint: '/test',
        parseRequest: mock(),
        transformRequest: mock(),
        transformResponse: mock(),
        extractUsage: mock(),
        formatResponse: mock(),
        transformStream(stream: ReadableStream): ReadableStream {
          const decoder = new TextDecoder();
          return new ReadableStream({
            async start(controller) {
              const reader = stream.getReader();
              let buffer = '';
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
              }
              for (const line of buffer.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                controller.enqueue(JSON.parse(trimmed));
              }
              controller.close();
            },
          });
        },
        formatStream(stream: ReadableStream): ReadableStream {
          const encoder = new TextEncoder();
          return new ReadableStream({
            async start(controller) {
              const reader = stream.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
              }
              controller.close();
            },
          });
        },
      } as unknown as Transformer;
      registerSpy(TransformerFactory, 'getTransformer').mockReturnValue(fakeTransformer);

      const encoder = new TextEncoder();
      const rawStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('{"model":"upstream/slug","delta":{"content":"ok"}}\n')
          );
          controller.enqueue(
            encoder.encode('{"model":"upstream/slug","delta":{},"finish_reason":"stop"}\n')
          );
          controller.close();
        },
      });

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-stream',
        model: 'upstream/slug',
        content: null,
        stream: rawStream,
        plexus: {
          provider: 'openrouter-s',
          model: 'upstream/slug',
          apiType: 'chat',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-stream' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        fakeTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      const nodeStream = lastCall[0] as Readable;
      const chunks: string[] = [];
      const drain = Promise.withResolvers<void>();
      nodeStream.on('data', (c: Buffer) => chunks.push(c.toString()));
      nodeStream.once('end', drain.resolve);
      nodeStream.once('error', drain.reject);
      await drain.promise;
      const text = chunks.join('');
      expect(text).not.toContain('upstream/slug');
      expect(text).toContain('claude-sonnet-5-5');
    });

    test('bypass unary overwrites the raw provider body model field', async () => {
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-bypass',
        model: 'anthropic/claude-sonnet-5.5',
        content: 'ok',
        bypassTransformation: true,
        rawResponse: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'anthropic/claude-sonnet-5.5',
          content: [{ type: 'text', text: 'ok' }],
        },
        plexus: {
          provider: 'openrouter-s',
          model: 'anthropic/claude-sonnet-5.5',
          apiType: 'messages',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-bypass' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'messages'
      );

      const result = getLastSentJson();
      expect(result.model).toBe('claude-sonnet-5-5');
      expect(result.modelVersion).toBeUndefined();
      expect(usageRecord.incomingModelAlias).toBeUndefined();
    });

    test('bypass streaming rewrites model in raw SSE bytes', async () => {
      const encoder = new TextEncoder();
      const sseBytes = encoder.encode(
        'event: message_start\n' +
          'data: {"type":"message_start","message":{"id":"msg_1","model":"anthropic/claude-sonnet-5.5","role":"assistant","content":[]}}\n\n' +
          'event: content_block_delta\n' +
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
          'event: message_stop\n' +
          'data: {"type":"message_stop"}\n\n'
      );
      const rawStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseBytes);
          controller.close();
        },
      });

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-bypass-stream',
        model: 'anthropic/claude-sonnet-5.5',
        content: null,
        stream: rawStream,
        bypassTransformation: true,
        plexus: {
          provider: 'openrouter-s',
          model: 'anthropic/claude-sonnet-5.5',
          apiType: 'messages',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-bypass-stream' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'messages'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      const nodeStream = lastCall[0] as Readable;
      const chunks: string[] = [];
      const drain = Promise.withResolvers<void>();
      nodeStream.on('data', (c: Buffer) => chunks.push(c.toString()));
      nodeStream.once('end', drain.resolve);
      nodeStream.once('error', drain.reject);
      await drain.promise;
      const text = chunks.join('');
      expect(text).not.toContain('anthropic/claude-sonnet-5.5');
      expect(text).toContain('claude-sonnet-5-5');
      // Non-model lines pass through untouched.
      expect(text).toContain('text_delta');
      expect(text).toContain('message_stop');
    });

    test('bypass streaming rewrites model in CRLF-framed SSE bytes', async () => {
      const encoder = new TextEncoder();
      // CRLF line endings (\r\n) — the rewrite must strip the trailing \r
      // before matching so the model field is still overwritten.
      const sseBytes = encoder.encode(
        'event: message_start\r\n' +
          'data: {"type":"message_start","message":{"id":"msg_1","model":"anthropic/claude-sonnet-5.5","role":"assistant","content":[]}}\r\n' +
          '\r\n' +
          'event: message_stop\r\n' +
          'data: {"type":"message_stop"}\r\n' +
          '\r\n'
      );
      const rawStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseBytes);
          controller.close();
        },
      });

      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-bypass-crlf',
        model: 'anthropic/claude-sonnet-5.5',
        content: null,
        stream: rawStream,
        bypassTransformation: true,
        plexus: {
          provider: 'openrouter-s',
          model: 'anthropic/claude-sonnet-5.5',
          apiType: 'messages',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-bypass-crlf' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'messages'
      );

      const lastCall = (mockReply.send as any).mock.calls.at(-1);
      const nodeStream = lastCall[0] as Readable;
      const chunks: string[] = [];
      const drain = Promise.withResolvers<void>();
      nodeStream.on('data', (c: Buffer) => chunks.push(c.toString()));
      nodeStream.once('end', drain.resolve);
      nodeStream.once('error', drain.reject);
      await drain.promise;
      const text = chunks.join('');
      expect(text).not.toContain('anthropic/claude-sonnet-5.5');
      expect(text).toContain('claude-sonnet-5-5');
      expect(text).toContain('message_stop');
    });

    test('bypass unary preserves the raw debug snapshot when rewriting model', async () => {
      const requestId = 'req-echo-bypass-debug';
      const rawResponse = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'anthropic/claude-sonnet-5.5',
        content: [{ type: 'text', text: 'ok' }],
      };
      // The dispatcher stores the raw body by reference (DebugManager
      // .addRawResponse does not copy). handleResponse must not mutate that
      // object when rewriting the client-facing model, or the persisted
      // debug trace would show the alias instead of the upstream slug.
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-bypass-debug',
        model: 'anthropic/claude-sonnet-5.5',
        content: 'ok',
        bypassTransformation: true,
        rawResponse,
        plexus: {
          provider: 'openrouter-s',
          model: 'anthropic/claude-sonnet-5.5',
          apiType: 'messages',
          requestedModel: 'claude-sonnet-5-5',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId };

      await handleResponse(
        { id: requestId, headers: {} } as unknown as FastifyRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'messages'
      );

      // The client-facing body carries the alias...
      expect(getLastSentJson().model).toBe('claude-sonnet-5-5');
      // ...but the shared raw object is untouched (debug snapshot intact).
      expect(rawResponse.model).toBe('anthropic/claude-sonnet-5.5');
    });

    test('falls back to unifiedResponse.model when requestedModel is absent', async () => {
      const unifiedResponse: UnifiedChatResponse = {
        id: 'resp-echo-fallback',
        model: 'upstream/slug',
        content: 'ok',
        plexus: {
          provider: 'p',
          model: 'upstream/slug',
          apiType: 'chat',
        },
      };
      const usageRecord: Partial<UsageRecord> = { requestId: 'req-echo-fallback' };

      await handleResponse(
        mockRequest,
        mockReply,
        unifiedResponse,
        mockTransformer,
        usageRecord,
        mockStorage,
        Date.now(),
        'chat'
      );

      const result = getLastSentJson();
      expect(result.model).toBe('upstream/slug');
    });
  });
});
