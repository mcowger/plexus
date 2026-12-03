import { afterEach, beforeEach, describe, expect, it, mock, test } from 'bun:test';
import { PassThrough } from 'stream';

import { registerSpy } from '../../../test/test-utils';
import type { UsageRecord } from '../../types/usage';
import { DEFAULT_STALL_CONFIG } from '../../utils/stall';
import { StallInspector } from '../inspectors/stall-inspector';
import { UsageInspector } from '../inspectors/usage-logging';
import { DebugManager } from '../observability/debug-manager';
import { UsageStorageService } from '../observability/usage-storage';

describe('UsageInspector', () => {
  let mockStorage: any;
  let mockPricing: any;

  beforeEach(() => {
    mockStorage = {
      saveRequest: mock(() => Promise.resolve()),
      updatePerformanceMetrics: mock(() => Promise.resolve()),
    };
    mockPricing = {
      inputCostPerToken: 0.00001,
      outputCostPerToken: 0.00003,
    };
  });

  afterEach(() => {
    const dm = DebugManager.getInstance();
    dm.setEnabled(false);
  });

  describe('extractUsageFromReconstructed', () => {
    it('should capture cached_tokens from OpenAI usage response with top-level cached_tokens', async () => {
      const requestId = 'test-request-with-cache-toplevel';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'chat',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [{ role: 'user', content: 'Hello' }] });

      debugManager.addReconstructedRawResponse(requestId, {
        id: 'chatcmpl-abc123',
        object: 'chat.completion',
        created: Date.now(),
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello!' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cached_tokens: 25,
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensCached).toBe(25);
    });

    it('should capture cached_tokens from OpenAI prompt_tokens_details', async () => {
      const requestId = 'test-request-cache-details';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'chat',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [{ role: 'user', content: 'Hello' }] });

      debugManager.addReconstructedRawResponse(requestId, {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          prompt_tokens_details: {
            cached_tokens: 30,
          },
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensCached).toBe(30);
    });

    it('should prefer prompt_tokens_details.cached_tokens when both are present', async () => {
      const requestId = 'test-request-cache-both';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'chat',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [{ role: 'user', content: 'Hello' }] });

      debugManager.addReconstructedRawResponse(requestId, {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cached_tokens: 20,
          prompt_tokens_details: {
            cached_tokens: 35,
          },
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensCached).toBe(35);
    });

    it('should handle Anthropic cache_read_input_tokens', async () => {
      const requestId = 'test-anthropic-cache';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'messages',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [{ role: 'user', content: 'Hello' }] });

      debugManager.addReconstructedRawResponse(requestId, {
        usage: {
          input_tokens: 200,
          output_tokens: 75,
          cache_read_input_tokens: 150,
          cache_creation_input_tokens: 25,
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensCached).toBe(150);
      expect(capturedRecord!.tokensCacheWrite).toBe(25);
    });

    it('should handle Gemini cachedContentTokenCount', async () => {
      const requestId = 'test-gemini-cache';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'gemini',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, {
        contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      });

      debugManager.addReconstructedRawResponse(requestId, {
        usageMetadata: {
          promptTokenCount: 50,
          candidatesTokenCount: 25,
          cachedContentTokenCount: 40,
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensCached).toBe(40);
    });

    it('should extract reasoning tokens from OpenAI completion_tokens_details', async () => {
      const requestId = 'test-reasoning-tokens';
      const startTime = Date.now() - 100;

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'chat',
        undefined,
        undefined
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, {
        messages: [{ role: 'user', content: 'Think carefully' }],
      });

      debugManager.addReconstructedRawResponse(requestId, {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          completion_tokens_details: {
            reasoning_tokens: 25,
          },
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensReasoning).toBe(25);
    });

    it('should estimate input tokens using incoming API type when provider API type differs', async () => {
      const requestId = 'test-input-estimation-incoming-api-type';
      const startTime = Date.now() - 100;
      const originalRequest = {
        messages: [{ role: 'user', content: 'Count these words for input estimation.' }],
      };

      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        true,
        'gemini',
        'chat',
        originalRequest
      );

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, originalRequest);

      // Simulate reconstructed provider response with no prompt/input token count available.
      // This should trigger input fallback estimation from original request.
      debugManager.addReconstructedRawResponse(requestId, {
        usageMetadata: {
          promptTokenCount: 0,
          candidatesTokenCount: 12,
        },
      });

      const mockStream = new PassThrough();

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
        return Promise.resolve();
      });

      mockStream.pipe(inspector);
      mockStream.end();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.tokensInput).toBeGreaterThan(0);
      // The provider DID report output usage (candidatesTokenCount: 12), so
      // output estimation must NOT run (and must not overwrite the real
      // count) — the record is not flagged as estimated; only the
      // input-token fallback (which fires whenever the provider reports 0
      // input tokens) filled in tokensInput above.
      expect(capturedRecord!.tokensOutput).toBe(12);
      expect(capturedRecord!.tokensEstimated).not.toBe(1);
    });

    it('does not update performance metrics for errored streams', async () => {
      const requestId = 'test-error-performance-metrics';
      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        {
          requestId,
          provider: 'google',
          selectedModelName: 'gemini-3.6-flash',
          responseStatus: 'error',
        } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        Date.now() - 100,
        false,
        'gemini',
        undefined,
        undefined
      );

      const source = new PassThrough();
      source.pipe(inspector);
      source.end();
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockStorage.saveRequest).toHaveBeenCalled();
      expect(mockStorage.updatePerformanceMetrics).not.toHaveBeenCalled();
    });
  });

  describe('_destroy() — client disconnect handling', () => {
    function makeInspector(requestId: string, startTime: number) {
      return new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        startTime,
        false,
        'chat',
        undefined,
        undefined
      );
    }

    it('records responseStatus=cancelled when stream is destroyed before completion', async () => {
      const requestId = 'test-destroy-cancelled';
      const startTime = Date.now() - 200;
      const inspector = makeInspector(requestId, startTime);
      // Must attach error listener — destroying with an Error would otherwise throw uncaught
      inspector.on('error', () => {});

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const src = new PassThrough();
      src.pipe(inspector);
      src.write('data: partial chunk\n\n');
      // Destroy before end — simulates client disconnect
      inspector.destroy(new Error('client_disconnected'));

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseStatus).toBe('cancelled');
      expect(capturedRecord!.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('records responseStatus=timeout when destroyed with a TimeoutError', async () => {
      const requestId = 'test-destroy-timeout';
      const startTime = Date.now() - 500;
      const inspector = makeInspector(requestId, startTime);
      inspector.on('error', () => {});

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const src = new PassThrough();
      src.pipe(inspector);

      const timeoutErr = new Error('Upstream timeout');
      timeoutErr.name = 'TimeoutError';
      inspector.destroy(timeoutErr);

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseStatus).toBe('timeout');
    });

    it('does not double-save when _flush runs normally then destroy is called', async () => {
      const requestId = 'test-no-double-save';
      const startTime = Date.now() - 100;

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [] });
      debugManager.addReconstructedRawResponse(requestId, {
        choices: [{ finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });

      const inspector = makeInspector(requestId, startTime);
      inspector.on('error', () => {});

      let saveCount = 0;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async () => {
        saveCount++;
      });

      const src = new PassThrough();
      src.pipe(inspector);

      // Normal end — _flush fires, sets _flushed = true
      src.end();
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Simulate a post-completion write error triggering destroy
      inspector.destroy(new Error('EPIPE'));
      await new Promise((resolve) => setTimeout(resolve, 100));

      // saveRequest must be called exactly once (from _flush, not again from _destroy)
      expect(saveCount).toBe(1);
    });

    it('saves with partial tokens from DebugManager when cancelled mid-stream', async () => {
      const requestId = 'test-destroy-partial-tokens';
      const startTime = Date.now() - 1000;

      const debugManager = DebugManager.getInstance();
      debugManager.setEnabled(true);
      debugManager.startLog(requestId, { messages: [] });
      // Simulate partial token data accumulated before disconnect
      debugManager.addReconstructedRawResponse(requestId, {
        choices: [{ finish_reason: null }],
        usage: { prompt_tokens: 50, completion_tokens: 0, total_tokens: 50 },
      });

      const inspector = makeInspector(requestId, startTime);
      inspector.on('error', () => {});

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const src = new PassThrough();
      src.pipe(inspector);
      src.write('data: partial\n\n');
      inspector.destroy(new Error('client_disconnected'));

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseStatus).toBe('cancelled');
      expect(capturedRecord!.tokensInput).toBe(50);
    });
  });

  describe('setStallInspector() — byte stats capture', () => {
    it('captures responseBytes and semanticBytes on normal completion for chat streams', async () => {
      const requestId = 'test-stall-bytes-chat';
      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        Date.now() - 100,
        false,
        'chat'
      );
      const stallInspector = new StallInspector(
        requestId,
        DEFAULT_STALL_CONFIG,
        new AbortController()
      );
      stallInspector.setProgressApiType('chat');
      inspector.setStallInspector(stallInspector);

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const payload = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
      const source = new PassThrough();
      inspector.resume();
      const ended = new Promise<void>((resolve) => inspector.once('end', resolve));
      source.pipe(stallInspector).pipe(inspector);
      source.end(payload);
      await ended;

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseBytes).toBe(Buffer.byteLength(payload, 'utf8'));
      expect(capturedRecord!.semanticBytes).toBe(Buffer.byteLength(payload, 'utf8'));
    });

    it('records distinct responseBytes and semanticBytes when Responses lifecycle events are excluded', async () => {
      const requestId = 'test-stall-bytes-responses-complete';
      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        Date.now() - 100,
        false,
        'responses'
      );
      const stallInspector = new StallInspector(
        requestId,
        DEFAULT_STALL_CONFIG,
        new AbortController()
      );
      stallInspector.setProgressApiType('responses');
      inspector.setStallInspector(stallInspector);

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const createdFrame =
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n';
      const deltaFrame =
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}\n\n';
      const completedFrame =
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1"}}\n\n';
      const totalPayload = createdFrame + deltaFrame + completedFrame;

      const source = new PassThrough();
      inspector.resume();
      const ended = new Promise<void>((resolve) => inspector.once('end', resolve));
      source.pipe(stallInspector).pipe(inspector);
      source.end(totalPayload);
      await ended;

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseBytes).toBe(Buffer.byteLength(totalPayload, 'utf8'));
      expect(capturedRecord!.semanticBytes).toBe(Buffer.byteLength(deltaFrame, 'utf8'));
      expect(capturedRecord!.semanticBytes!).toBeLessThan(capturedRecord!.responseBytes!);
    });

    it('captures distinct responseBytes and semanticBytes on stream _destroy()', async () => {
      const requestId = 'test-stall-bytes-responses-destroy';
      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        Date.now() - 100,
        false,
        'responses'
      );
      inspector.on('error', () => {});

      const stallInspector = new StallInspector(
        requestId,
        DEFAULT_STALL_CONFIG,
        new AbortController()
      );
      stallInspector.setProgressApiType('responses');
      inspector.setStallInspector(stallInspector);

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const createdFrame =
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_2"}}\n\n';
      const deltaFrame =
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n';

      const source = new PassThrough();
      inspector.resume();
      source.pipe(stallInspector).pipe(inspector);
      source.write(createdFrame);
      source.write(deltaFrame);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const closed = new Promise<void>((resolve) => inspector.once('close', resolve));
      inspector.destroy(new Error('client_disconnected'));
      await closed;

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseStatus).toBe('cancelled');
      expect(capturedRecord!.responseBytes).toBe(
        Buffer.byteLength(createdFrame + deltaFrame, 'utf8')
      );
      expect(capturedRecord!.semanticBytes).toBe(Buffer.byteLength(deltaFrame, 'utf8'));
    });

    it('leaves responseBytes and semanticBytes undefined when zero bytes were received', async () => {
      const requestId = 'test-stall-bytes-zero';
      const inspector = new UsageInspector(
        requestId,
        mockStorage,
        { requestId } as Partial<UsageRecord>,
        mockPricing,
        undefined,
        Date.now() - 100,
        false,
        'chat'
      );
      const stallInspector = new StallInspector(
        requestId,
        DEFAULT_STALL_CONFIG,
        new AbortController()
      );
      inspector.setStallInspector(stallInspector);

      let capturedRecord: UsageRecord | null = null;
      registerSpy(mockStorage, 'saveRequest').mockImplementation(async (record: UsageRecord) => {
        capturedRecord = record;
      });

      const source = new PassThrough();
      inspector.resume();
      const ended = new Promise<void>((resolve) => inspector.once('end', resolve));
      source.pipe(stallInspector).pipe(inspector);
      source.end();
      await ended;

      expect(capturedRecord).not.toBeNull();
      expect(capturedRecord!.responseBytes).toBeUndefined();
      expect(capturedRecord!.semanticBytes).toBeUndefined();
    });
  });
});
