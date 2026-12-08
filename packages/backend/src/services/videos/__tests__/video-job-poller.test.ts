import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import { asFetch } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import type { PlexusConfig } from '../../../config';
import { getDatabase, getSchema } from '../../../db/client';
import type { VideoJobRecord } from '../../../types/video';
import { UsageStorageService } from '../../observability/usage-storage';
import { VideoJobPoller } from '../video-job-poller';
import { VideoJobStorageService } from '../video-job-storage';

const POLL_CONFIG = {
  providers: {
    openai: {
      api_key: 'sk-test',
      api_base_url: 'https://api.openai.com/v1',
      models: {
        'sora-2': {
          type: 'video' as const,
          pricing: { source: 'simple' as const, input: 0, output: 0 },
        },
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
  },
  keys: {},
  failover: { enabled: false, retryableStatusCodes: [], retryableErrors: [] },
  quotas: [],
  video: { pollIntervalSeconds: 10, maxJobMinutes: 60 },
} as unknown as PlexusConfig;

const NOW = 2_000_000;

function job(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  const id = `video_${crypto.randomUUID()}`;
  return {
    id,
    requestId: `req_${id}`,
    apiKey: null,
    attribution: null,
    dialect: 'openai',
    incomingAlias: 'sora',
    provider: 'openai',
    targetModel: 'sora-2',
    targetApiType: 'openai-videos',
    canonicalModel: null,
    upstreamJobId: `upstream_${id}`,
    upstreamPollUrl: null,
    status: 'in_progress',
    progress: null,
    outputCount: null,
    error: null,
    prompt: 'a cat',
    durationSeconds: null,
    resolution: null,
    aspectRatio: null,
    size: null,
    hasAudio: null,
    pricing: null,
    providerDiscount: null,
    usageSnapshot: null,
    cost: null,
    costSource: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    expiresAt: null,
    nextPollAt: NOW - 1,
    pollFailures: 0,
    contentDeletedAt: null,
    ...overrides,
  } as VideoJobRecord;
}

describe('VideoJobPoller', () => {
  let storage: VideoJobStorageService;
  let usage: UsageStorageService;
  let poller: VideoJobPoller;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;

  beforeEach(async () => {
    // The test DB is shared across files; listDue must only see this file's jobs.
    await getDatabase().delete(getSchema().videoJobs);
    setConfigForTesting(POLL_CONFIG);
    spyOn(Date, 'now').mockImplementation(() => NOW);
    fetchSpy = spyOn(globalThis, 'fetch');
    storage = new VideoJobStorageService();
    usage = {
      saveRequest: mock(),
      saveError: mock(),
    } as unknown as UsageStorageService;
    poller = new VideoJobPoller({ videoJobs: storage, usageStorage: usage });
  });

  afterEach(async () => {
    await poller.stop();
  });

  it('marks a completed upstream job terminal and writes usage', async () => {
    const record = job();
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => Response.json({ id: 'upstream', status: 'completed', progress: 100 }))
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('completed');
    expect(stored?.nextPollAt).toBeNull();
    expect(usage.saveRequest).toHaveBeenCalledTimes(1);
  });

  it('backs off with a growing delay when the upstream request rejects', async () => {
    const record = job();
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => {
        throw new TypeError('fetch failed');
      })
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('in_progress');
    expect(stored?.pollFailures).toBe(1);
    expect(stored?.nextPollAt).toBe(NOW + 10_000 * 2);
  });

  it('fails the job when the upstream job no longer exists', async () => {
    const record = job();
    await storage.insert(record);
    fetchSpy.mockImplementation(asFetch(async () => new Response('nope', { status: 404 })));

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error?.code).toBe('not_found');
  });

  it('charges the per_second estimate when upstream reports no cost', async () => {
    const record = job({
      durationSeconds: 10,
      pricing: { source: 'per_second', amount: 0.1 },
    });
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => Response.json({ id: 'upstream', status: 'completed', progress: 100 }))
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('completed');
    expect(stored?.cost).toBeCloseTo(1);
    expect(stored?.costSource).toBe('per_second');
  });

  it('expires a job past maxJobMinutes and records the computed estimate', async () => {
    const record = job({
      createdAt: NOW - 61 * 60_000,
      durationSeconds: 10,
      pricing: { source: 'per_second', amount: 0.1 },
    });
    await storage.insert(record);

    fetchSpy.mockImplementation(
      asFetch(async () => Response.json({ id: 'upstream', status: 'in_progress', progress: 50 }))
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('expired');
    expect(stored?.error?.code).toBe('expired');
    expect(stored?.cost).toBeCloseTo(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('finalizes a job that completed upstream before its deadline with the real outcome', async () => {
    const record = job({
      createdAt: NOW - 61 * 60_000,
      durationSeconds: 10,
      pricing: { source: 'per_second', amount: 0.1 },
    });
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => Response.json({ id: 'upstream', status: 'completed', progress: 100 }))
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('completed');
    expect(stored?.error).toBeNull();
    expect(stored?.cost).toBeCloseTo(1);
  });

  it('fails the job when its provider is no longer configured', async () => {
    setConfigForTesting({ ...POLL_CONFIG, providers: {} } as PlexusConfig);
    const record = job();
    await storage.insert(record);

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error?.code).toBe('provider_unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { hint: undefined, expectedDelayMs: 10_000 },
    { hint: new Date(NOW + 2_000).toISOString(), expectedDelayMs: 10_000 },
    { hint: new Date(NOW + 60_000).toISOString(), expectedDelayMs: 60_000 },
  ])(
    'schedules the later of the interval and upstream hint %p',
    async ({ hint, expectedDelayMs }) => {
      setConfigForTesting({
        ...POLL_CONFIG,
        providers: {
          wokey: {
            api_key: 'wk-test',
            api_base_url: { 'wokey-videos': 'https://api.wokey.example/v1' },
            models: {
              'wok-1': {
                type: 'video' as const,
                pricing: { source: 'simple' as const, input: 0, output: 0 },
              },
            },
          },
        },
      } as unknown as PlexusConfig);
      const record = job({
        provider: 'wokey',
        targetModel: 'wok-1',
        targetApiType: 'wokey-videos',
      });
      await storage.insert(record);
      fetchSpy.mockImplementation(
        asFetch(async () =>
          Response.json({
            id: 'upstream',
            status: 'in_progress',
            next_poll_at: hint ?? null,
          })
        )
      );

      await poller.tick();

      const stored = await storage.get(record.id);
      expect(stored?.status).toBe('in_progress');
      expect(stored?.nextPollAt).toBe(NOW + expectedDelayMs);
    }
  );

  it('stores upstream progress on a non-terminal update', async () => {
    const record = job();
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => Response.json({ id: 'upstream', status: 'in_progress', progress: 40 }))
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('in_progress');
    expect(stored?.progress).toBe(40);
  });

  it('does not finalize a job whose stored row turned terminal during the poll', async () => {
    const record = job();
    await storage.insert(record);
    fetchSpy.mockImplementation(
      asFetch(async () => {
        await storage.update(record.id, { status: 'cancelled' });
        return Response.json({
          id: 'upstream',
          status: 'completed',
          progress: 100,
        });
      })
    );

    await poller.tick();

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('cancelled');
    expect(usage.saveRequest).not.toHaveBeenCalled();
  });

  it('stop() waits for an in-flight poll to settle', async () => {
    const record = job();
    await storage.insert(record);
    const started = Promise.withResolvers<void>();
    const upstream = Promise.withResolvers<Response>();
    fetchSpy.mockImplementation(
      asFetch(() => {
        started.resolve();
        return upstream.promise;
      })
    );

    const ticking = poller.tick();
    await started.promise;
    const stopping = poller.stop();
    upstream.resolve(Response.json({ id: 'upstream', status: 'completed', progress: 100 }));

    await stopping;
    await ticking;
    expect((await storage.get(record.id))?.status).toBe('completed');
  });

  it('aborts a hung status request when stop() is called', async () => {
    const record = job();
    await storage.insert(record);
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    fetchSpy.mockImplementation(
      asFetch((_url, init) => {
        const hung = Promise.withResolvers<Response>();
        const signal = init?.signal ?? new AbortController().signal;
        signals.push(signal);
        signal.addEventListener('abort', () =>
          hung.reject(new DOMException('aborted', 'AbortError'))
        );
        started.resolve();
        return hung.promise;
      })
    );

    const ticking = poller.tick();
    await started.promise;
    await poller.stop();
    await ticking;
    expect(signals[0]?.aborted).toBe(true);
  });

  it('keeps polling other jobs while one upstream request is slow', async () => {
    const records = Array.from({ length: 9 }, () => job());
    for (const record of records) await storage.insert(record);
    const slowId = records[0]!.upstreamJobId;
    const slow = Promise.withResolvers<Response>();
    const allPolled = Promise.withResolvers<void>();
    const polled: string[] = [];
    fetchSpy.mockImplementation(
      asFetch((url) => {
        const id = String(url).split('/').pop() ?? '';
        polled.push(id);
        if (polled.length === records.length) allPolled.resolve();
        if (id === slowId) return slow.promise;
        return Promise.resolve(Response.json({ id, status: 'completed', progress: 100 }));
      })
    );

    const ticking = poller.tick();
    // With one chunked batch the first four would wait on the slow request; a worker pool
    // lets the other three slots drain the remaining eight jobs, so every job gets polled
    // while the slow request is still pending.
    await allPolled.promise;
    expect(polled).toHaveLength(records.length);

    slow.resolve(Response.json({ id: slowId, status: 'completed', progress: 100 }));
    await ticking;
  });

  it('does not let a poll in flight overwrite a job cancelled meanwhile', async () => {
    const record = job();
    await storage.insert(record);
    const started = Promise.withResolvers<void>();
    const upstream = Promise.withResolvers<Response>();
    fetchSpy.mockImplementation(
      asFetch(() => {
        started.resolve();
        return upstream.promise;
      })
    );

    const ticking = poller.tick();
    await started.promise;
    await storage.claimTerminal(record.id, {
      status: 'cancelled',
      nextPollAt: null,
    });
    upstream.resolve(Response.json({ id: 'upstream', status: 'in_progress', progress: 40 }));
    await ticking;

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('cancelled');
    expect(stored?.progress).toBeNull();
  });
});
