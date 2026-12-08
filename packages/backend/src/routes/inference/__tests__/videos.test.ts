import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { Mock } from 'bun:test';

import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';

import { asFetch } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import type { PlexusConfig } from '../../../config';
import type { Dispatcher } from '../../../services/dispatch/dispatcher';
import type { UsageStorageService } from '../../../services/observability/usage-storage';
import type { QuotaEnforcer } from '../../../services/quota/quota-enforcer';
import { VideoJobStorageService } from '../../../services/videos/video-job-storage';
import type { VideoDispatchResult, VideoJobRecord } from '../../../types/video';
import { registerVideosRoute } from '../videos';

const CONFIG = {
  providers: {
    openai: {
      api_key: 'sk-test',
      api_base_url: 'https://api.openai.com/v1',
      models: {
        'sora-2': {
          type: 'video' as const,
          pricing: { source: 'per_second' as const, amount: 0.1 },
        },
      },
    },
    wokey: {
      api_key: 'sk-wokey',
      api_base_url: { 'wokey-videos': 'https://api.wokey.ai/v1' },
      models: {
        seedance: { type: 'video' as const, access_via: ['wokey-videos'] },
      },
    },
  },
  models: {
    sora: {
      type: 'video' as const,
      priority: 'selector' as const,
      sticky_session: false,
      targets: [{ provider: 'openai', model: 'sora-2' }],
    },
    'chat-model': {
      type: 'text' as const,
      priority: 'selector' as const,
      sticky_session: false,
      targets: [{ provider: 'openai', model: 'gpt' }],
    },
  },
  keys: {
    'test-key-1': { secret: 'sk-valid-key', comment: 'Test Key' },
  },
} as unknown as PlexusConfig;

const DISPATCH_RESULT = {
  create: {
    upstreamJobId: 'upstream-1',
    update: { status: 'queued' },
  },
  provider: 'openai',
  targetModel: 'sora-2',
  targetApiType: 'openai-videos',
  canonicalModel: 'sora',
  pricing: { source: 'per_second', amount: 0.1 },
  attemptCount: 1,
} as unknown as VideoDispatchResult;

function jobRecord(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  const id = `video_${crypto.randomUUID()}`;
  const now = Date.now();
  return {
    id,
    requestId: `req_${id}`,
    apiKey: 'test-key-1',
    attribution: null,
    dialect: 'openai',
    incomingAlias: 'sora',
    provider: 'openai',
    targetModel: 'sora-2',
    targetApiType: 'openai-videos',
    canonicalModel: 'sora',
    upstreamJobId: `up_${id}`,
    upstreamPollUrl: null,
    status: 'completed',
    progress: 100,
    outputCount: 1,
    error: null,
    prompt: 'a cat',
    durationSeconds: 4,
    resolution: null,
    aspectRatio: null,
    size: '1280x720',
    hasAudio: null,
    pricing: null,
    providerDiscount: null,
    usageSnapshot: { requestId: `req_${id}` },
    cost: 0.4,
    costSource: 'per_second',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    expiresAt: null,
    nextPollAt: null,
    pollFailures: 0,
    contentDeletedAt: null,
    ...overrides,
  };
}

describe('Videos routes', () => {
  let fastify: FastifyInstance;
  let storage: VideoJobStorageService;
  let usage: UsageStorageService;
  let emitted: Record<string, unknown>[];
  let dispatchVideoCreate: Mock<Dispatcher['dispatchVideoCreate']>;
  let dispatcher: Dispatcher;

  async function buildServer(
    quotaEnforcer?: QuotaEnforcer,
    keyName = 'test-key-1'
  ): Promise<FastifyInstance> {
    const server = Fastify();
    server.addHook('onRequest', async (request) => {
      Object.assign(request, { keyName });
    });
    await server.register(async (protectedRoutes) => {
      await registerVideosRoute(protectedRoutes, dispatcher, usage, storage, quotaEnforcer);
    });
    return server;
  }

  beforeEach(async () => {
    setConfigForTesting(CONFIG);
    storage = new VideoJobStorageService();
    emitted = [];
    usage = {
      emitStartedAsync: mock(),
      emitUpdatedAsync: mock((record: Record<string, unknown>) => {
        emitted.push(record);
      }),
      saveRequest: mock(),
      saveError: mock(),
      saveDebugLog: mock(),
    } as unknown as UsageStorageService;
    dispatchVideoCreate = mock(async () => DISPATCH_RESULT);
    dispatcher = { dispatchVideoCreate } as unknown as Dispatcher;
    fastify = await buildServer();
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('accepts a JSON create, stores the job, and records the parsed dialect on usage', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v1/videos',
      headers: { 'content-type': 'application/json' },
      payload: { model: 'sora', prompt: 'a cat', seconds: '5' },
      remoteAddress: '127.0.0.1',
    });
    expect(res.statusCode).toBe(202);
    const stored = await storage.get(res.json().id);
    expect(stored?.status).toBe('queued');
    expect(stored?.upstreamJobId).toBe('upstream-1');

    expect(emitted.some((r) => r.incomingApiType === 'videos:openai')).toBe(true);
    expect(emitted.some((r) => r.incomingApiType === 'videos')).toBe(false);
  });

  it('returns 429 and dispatches nothing when the global quota is exhausted', async () => {
    await fastify.close();
    const quota = {
      loadQuotaContext: mock(async () => ({
        blockedGlobal: {
          quotaName: 'daily',
          limitType: 'requests',
          limit: 1,
          currentUsage: 1,
          remaining: 0,
          allowed: false,
          resetsAtMs: 0,
          scope: {},
          global: true,
          shared: false,
          source: 'assigned',
        },
      })),
      recordUsage: mock(),
    } as unknown as QuotaEnforcer;
    fastify = await buildServer(quota);

    const res = await fastify.inject({
      method: 'POST',
      url: '/v1/videos',
      headers: { 'content-type': 'application/json' },
      payload: { model: 'sora', prompt: 'a cat' },
    });
    expect(res.statusCode).toBe(429);
    expect(dispatchVideoCreate).not.toHaveBeenCalled();
  });

  it('returns 404 for content of a job that is not completed', async () => {
    const created = await fastify.inject({
      method: 'POST',
      url: '/v1/videos',
      headers: { 'content-type': 'application/json' },
      payload: { model: 'sora', prompt: 'a cat' },
    });

    const res = await fastify.inject({
      method: 'GET',
      url: `/v1/videos/${created.json().id}/content`,
    });
    expect(res.statusCode).toBe(404);
  });

  it('answers GET in the job dialect and hides other keys’ jobs', async () => {
    const own = jobRecord({ dialect: 'openrouter', status: 'queued', outputCount: null });
    const foreign = jobRecord({ apiKey: 'someone-else' });
    await storage.insert(own);
    await storage.insert(foreign);

    const res = await fastify.inject({ method: 'GET', url: `/v1/videos/${own.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: own.id, status: 'pending' });
    expect(res.json().polling_url).toMatch(new RegExp(`^https?://.+/v1/videos/${own.id}$`));

    const hidden = await fastify.inject({ method: 'GET', url: `/v1/videos/${foreign.id}` });
    expect(hidden.statusCode).toBe(404);
  });

  it('lists only the caller’s jobs, newest first, with cursor pagination', async () => {
    await fastify.close();
    const keyName = `list-key-${crypto.randomUUID()}`;
    fastify = await buildServer(undefined, keyName);
    const base = Date.now();
    const jobs = [0, 1, 2].map((i) =>
      jobRecord({ apiKey: keyName, createdAt: base + i, updatedAt: base + i })
    );
    for (const job of jobs) await storage.insert(job);
    await storage.insert(jobRecord({ apiKey: 'someone-else' }));

    const first = await fastify.inject({ method: 'GET', url: '/v1/videos?limit=2' });
    expect(first.json()).toMatchObject({ object: 'list', has_more: true });
    expect(first.json().data.map((j: { id: string }) => j.id)).toEqual([jobs[2]!.id, jobs[1]!.id]);

    const second = await fastify.inject({
      method: 'GET',
      url: `/v1/videos?limit=2&after=${first.json().last_id}`,
    });
    expect(second.json().has_more).toBe(false);
    expect(second.json().data.map((j: { id: string }) => j.id)).toEqual([jobs[0]!.id]);
  });

  it('streams content with Range forwarded and upstream range headers passed back', async () => {
    const job = jobRecord();
    await storage.insert(job);
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-range': 'bytes 0-3/100',
              'content-length': '4',
            },
          })
      )
    );

    const res = await fastify.inject({
      method: 'GET',
      url: `/v1/videos/${job.id}/content`,
      headers: { range: 'bytes=0-3' },
    });

    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 0-3/100');
    expect([...res.rawPayload]).toEqual([1, 2, 3, 4]);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      `https://api.openai.com/v1/videos/${job.upstreamJobId}/content?variant=video`
    );
    expect(new Headers(init?.headers).get('range')).toBe('bytes=0-3');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test');
  });

  it('passes an upstream 410 through and rejects non-video variants', async () => {
    const job = jobRecord();
    await storage.insert(job);
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => new Response('gone', { status: 410 }))
    );

    const gone = await fastify.inject({ method: 'GET', url: `/v1/videos/${job.id}/content` });
    expect(gone.statusCode).toBe(410);

    const variant = await fastify.inject({
      method: 'GET',
      url: `/v1/videos/${job.id}/content?variant=thumbnail`,
    });
    expect(variant.statusCode).toBe(400);
  });

  it('cancels a running Wokey job upstream and finalizes it as cancelled', async () => {
    const job = jobRecord({
      provider: 'wokey',
      targetModel: 'seedance',
      targetApiType: 'wokey-videos',
      status: 'in_progress',
      completedAt: null,
      outputCount: null,
    });
    await storage.insert(job);
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => Response.json({ id: job.upstreamJobId, status: 'cancelled' }))
    );

    const res = await fastify.inject({ method: 'DELETE', url: `/v1/videos/${job.id}` });

    expect(res.statusCode).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://api.wokey.ai/v1/videos/${job.upstreamJobId}`);
    expect(init?.method).toBe('DELETE');
    expect((await storage.get(job.id))?.status).toBe('cancelled');
    expect(usage.saveRequest).toHaveBeenCalled();
  });

  it('keeps a job running when the upstream cancel fails', async () => {
    const job = jobRecord({
      provider: 'wokey',
      targetModel: 'seedance',
      targetApiType: 'wokey-videos',
      status: 'in_progress',
      completedAt: null,
    });
    await storage.insert(job);
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => new Response('busy', { status: 503 }))
    );

    const res = await fastify.inject({ method: 'DELETE', url: `/v1/videos/${job.id}` });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect((await storage.get(job.id))?.status).toBe('in_progress');
  });

  it('leaves a job live when the upstream cancel reply still reports it running', async () => {
    const job = jobRecord({
      provider: 'wokey',
      targetModel: 'seedance',
      targetApiType: 'wokey-videos',
      status: 'in_progress',
      completedAt: null,
    });
    await storage.insert(job);
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () =>
        Response.json({ id: job.upstreamJobId, status: 'in_progress', progress: 40 })
      )
    );

    const res = await fastify.inject({ method: 'DELETE', url: `/v1/videos/${job.id}` });

    expect(res.statusCode).toBeLessThan(300);
    expect((await storage.get(job.id))?.status).toBe('in_progress');
    expect(usage.saveRequest).not.toHaveBeenCalled();
  });

  it('returns 409 when the target cannot cancel a running job', async () => {
    const job = jobRecord({ status: 'in_progress', completedAt: null });
    await storage.insert(job);
    const fetchSpy = spyOn(globalThis, 'fetch');

    const res = await fastify.inject({ method: 'DELETE', url: `/v1/videos/${job.id}` });

    expect(res.statusCode).toBe(409);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('deletes completed content upstream and marks it deleted', async () => {
    const job = jobRecord();
    await storage.insert(job);
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => Response.json({ id: job.upstreamJobId, deleted: true }))
    );

    const res = await fastify.inject({ method: 'DELETE', url: `/v1/videos/${job.id}` });

    expect(res.json()).toEqual({ id: job.id, object: 'video.deleted', deleted: true });
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe('DELETE');
    expect((await storage.get(job.id))?.contentDeletedAt).not.toBeNull();

    const content = await fastify.inject({ method: 'GET', url: `/v1/videos/${job.id}/content` });
    expect(content.statusCode).toBe(410);
  });

  it('lists only video aliases on /v1/videos/models', async () => {
    const res = await fastify.inject({ method: 'GET', url: '/v1/videos/models' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((m: { id: string }) => m.id)).toEqual(['sora']);
  });
});
