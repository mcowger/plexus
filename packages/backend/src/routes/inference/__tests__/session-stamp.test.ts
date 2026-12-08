import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import Fastify, { FastifyInstance } from 'fastify';

import { registerSpy } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import { Dispatcher } from '../../../services/dispatch/dispatcher';
import { DebugManager } from '../../../services/observability/debug-manager';
import { UsageStorageService } from '../../../services/observability/usage-storage';
import { SelectorFactory } from '../../../services/routing/selectors/factory';
import { VideoJobStorageService } from '../../../services/videos/video-job-storage';
import {
  AnthropicTransformer,
  GeminiTransformer,
  OpenAITransformer,
  ResponsesTransformer,
} from '../../../transformers';
import { registerInferenceRoutes } from '../index';

const ROOT = '3f1c9a52-7d0e-4b0a-9a55-0c1e5d2f8a11';
const SCOUT = 'c3a1f0d2-9e4b-4a77-8b21-5d6e7f809a0b';
const STAMP = { session_id: ROOT, agent_id: SCOUT };

// Every route that forwards a parsed body. The stamp is Plexus-internal: it must be read for the
// usage record, then gone before the transformer (and so any upstream request) or debug capture.
const CASES = [
  {
    name: 'chat',
    transformer: OpenAITransformer,
    url: '/v1/chat/completions',
    payload: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    },
  },
  {
    name: 'messages',
    transformer: AnthropicTransformer,
    url: '/v1/messages',
    payload: {
      model: 'test-model',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    },
  },
  {
    name: 'responses',
    transformer: ResponsesTransformer,
    url: '/v1/responses',
    payload: { model: 'test-model', input: 'hi' },
  },
  {
    name: 'gemini',
    transformer: GeminiTransformer,
    url: '/v1beta/models/test-model:generateContent',
    payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  },
] as const;

function expectNoStamp(body: unknown) {
  const text = JSON.stringify(body);
  expect(text).not.toContain('x_plexus');
  expect(text).not.toContain(ROOT);
  expect(text).not.toContain(SCOUT);
}

describe('x_plexus body stamp on inference routes', () => {
  let fastify: FastifyInstance;
  let savedDebugLogs: any[];
  let startedRecords: any[];
  let wasDebugEnabled: boolean;
  let dispatched: any;
  let dispatcher: Dispatcher;

  beforeEach(async () => {
    setConfigForTesting({
      providers: {},
      models: {},
      keys: { 'test-key-1': { secret: 'sk-valid-key', comment: 'Test Key' } },
      failover: {
        enabled: false,
        retryableStatusCodes: [429, 500, 502, 503, 504],
        retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
      },
      quotas: [],
    } as any);

    savedDebugLogs = [];
    startedRecords = [];
    const usageStorage = {
      saveRequest: mock(),
      saveError: mock(),
      updatePerformanceMetrics: mock(),
      emitStartedAsync: mock((record: any) => startedRecords.push({ ...record })),
      emitUpdatedAsync: mock(),
      saveDebugLog: mock((log: any) => savedDebugLogs.push(log)),
    } as unknown as UsageStorageService;

    const debugManager = DebugManager.getInstance();
    wasDebugEnabled = debugManager.isEnabled();
    debugManager.setStorage(usageStorage);
    debugManager.setEnabled(true);
    SelectorFactory.setUsageStorage(usageStorage);

    fastify = Fastify();
    dispatched = undefined;
    dispatcher = {
      dispatch: mock(async (request: unknown) => {
        dispatched = request;
        throw new Error('stop at dispatch');
      }),
    } as unknown as Dispatcher;
    await registerInferenceRoutes(fastify, dispatcher, usageStorage, new VideoJobStorageService());
    await fastify.ready();
  });

  afterEach(async () => {
    DebugManager.getInstance().setEnabled(wasDebugEnabled);
    await fastify.close();
  });

  it.each(CASES)(
    '$name records the stamped session and strips it before parsing',
    async ({ transformer, url, payload }) => {
      let parsedBody: unknown;
      registerSpy(transformer.prototype, 'parseRequest').mockImplementation(
        async (body: unknown) => {
          parsedBody = structuredClone(body);
          throw new Error('stop after capturing the parsed body');
        }
      );

      const response = await fastify.inject({
        method: 'POST',
        url,
        headers: {
          authorization: 'Bearer sk-valid-key',
          'content-type': 'application/json',
          // omp's own per-agent ids must lose to the stamp.
          'x-session-id': SCOUT,
        },
        payload: { ...payload, x_plexus: STAMP },
      });

      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(startedRecords[0]).toMatchObject({
        sessionId: ROOT,
        agentSessionId: SCOUT,
      });
      // Routes normalize the body before parsing (defaults, URL params), so look for the stamp
      // itself rather than comparing the whole payload.
      expectNoStamp(parsedBody);
      expect(savedDebugLogs).toHaveLength(1);
      expectNoStamp(savedDebugLogs[0].rawRequest);
      expect(JSON.stringify(parsedBody)).toContain('test-model');
    }
  );

  // Same-dialect requests are forwarded by cloning `originalBody`, so a stamp left in it would
  // ride to the upstream provider.
  it.each(CASES)(
    '$name hands the dispatcher a request whose original body has no stamp',
    async ({ url, payload }) => {
      await fastify.inject({
        method: 'POST',
        url,
        headers: {
          authorization: 'Bearer sk-valid-key',
          'content-type': 'application/json',
        },
        payload: { ...payload, x_plexus: STAMP },
      });

      expect(dispatcher.dispatch).toHaveBeenCalledTimes(1);
      expectNoStamp(dispatched.originalBody);
      // Every API shape carries the user text, so this proves the strip removed only the stamp.
      expect(JSON.stringify(dispatched.originalBody)).toContain('"hi"');
    }
  );
});
