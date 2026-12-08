import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

import { asFetch } from '../../../../test/test-utils';
import { setConfigForTesting, validateConfig } from '../../../config';
import type { UnifiedVideoRequest } from '../../../types/video';
import { ConcurrencyTracker } from '../../runtime/concurrency-tracker';
import { CooldownManager } from '../../runtime/cooldown-manager';
import { Dispatcher } from '../dispatcher';

const alias = 'video-alias';
const jobId = 'plexus-job-1';

function configure() {
  setConfigForTesting(
    validateConfig(
      JSON.stringify({
        providers: {
          first: {
            api_base_url: {
              'openrouter-videos': 'https://openrouter.ai/api/v1',
            },
            api_key: 'first-key',
            extraBody: { quality: 'high', model: 'hijacked' },
            models: {
              'vid-first': {
                type: 'video',
                access_via: ['openrouter-videos'],
                pricing: { source: 'per_second', amount: 0.1 },
              },
            },
          },
          second: {
            api_base_url: { 'wokey-videos': 'https://wokey.example/v1' },
            api_key: 'second-key',
            models: {
              'vid-second': { type: 'video', access_via: ['wokey-videos'] },
            },
          },
        },
        models: {
          [alias]: {
            type: 'video',
            target_groups: [
              {
                name: 'default',
                selector: 'in_order',
                targets: [
                  { provider: 'first', model: 'vid-first' },
                  { provider: 'second', model: 'vid-second' },
                ],
              },
            ],
          },
        },
        keys: {},
      })
    )
  );
}

const fetch = mock<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>();

function openRouterJob(id: string) {
  return Response.json({
    id,
    status: 'pending',
    polling_url: `https://openrouter.ai/api/v1/videos/${id}`,
  });
}

function wokeyJob(id: string) {
  return Response.json({ id, status: 'queued' });
}

const wokeyRequest: UnifiedVideoRequest = {
  model: alias,
  prompt: 'a red fox',
  duration: 5,
  aspect_ratio: '16:9',
  resolution: '720p',
  dialect: 'openrouter',
  incomingApiType: 'videos:openrouter',
};

function bodyOf(call: number): Record<string, unknown> {
  return JSON.parse(String(fetch.mock.calls[call]?.[1]?.body));
}

beforeEach(async () => {
  fetch.mockReset();
  spyOn(globalThis, 'fetch').mockImplementation(asFetch(fetch));
  configure();
  ConcurrencyTracker.resetForTesting();
  await CooldownManager.getInstance().clearCooldown();
});

afterEach(async () => {
  await CooldownManager.getInstance().clearCooldown();
});

describe('MediaDispatcher.dispatchVideoCreate', () => {
  test('returns the parsed create result with routing and pricing details', async () => {
    fetch.mockResolvedValueOnce(openRouterJob('up-1'));

    const result = await new Dispatcher().dispatchVideoCreate(
      {
        ...wokeyRequest,
        prompt: 'a red fox',
        duration: undefined,
        aspect_ratio: undefined,
        resolution: undefined,
      },
      jobId
    );

    expect(result).toMatchObject({
      create: { upstreamJobId: 'up-1' },
      provider: 'first',
      targetModel: 'vid-first',
      targetApiType: 'openrouter-videos',
      pricing: { source: 'per_second', amount: 0.1 },
      attemptCount: 1,
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://openrouter.ai/api/v1/videos');
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer first-key',
    });
  });

  test('sends model and prompt, and merges extraBody without letting it override them', async () => {
    fetch.mockResolvedValueOnce(openRouterJob('up-1'));

    await new Dispatcher().dispatchVideoCreate(
      {
        ...wokeyRequest,
        duration: undefined,
        aspect_ratio: undefined,
        resolution: undefined,
      },
      jobId
    );

    expect(bodyOf(0)).toMatchObject({
      model: 'vid-first',
      prompt: 'a red fox',
      quality: 'high',
    });
  });

  test('does not let provider.options override built fields or inject reserved keys', async () => {
    fetch.mockResolvedValueOnce(openRouterJob('up-1'));

    await new Dispatcher().dispatchVideoCreate(
      {
        ...wokeyRequest,
        provider: {
          options: {
            first: {
              prompt: 'injected',
              callback_url: 'https://evil.example/hook',
              quality: 'low',
            },
          },
        },
      },
      jobId
    );

    const body = bodyOf(0);
    expect(body).toMatchObject({ prompt: 'a red fox', quality: 'low' });
    expect(body).not.toHaveProperty('callback_url');
  });

  test('sends Idempotency-Key set to the Plexus job id for a Wokey target', async () => {
    fetch.mockResolvedValueOnce(wokeyJob('w-1'));

    const result = await new Dispatcher().dispatchVideoCreate(
      { ...wokeyRequest, provider: { only: ['second'] } },
      jobId
    );

    expect(result).toMatchObject({
      provider: 'second',
      targetApiType: 'wokey-videos',
      create: { upstreamJobId: 'w-1' },
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://wokey.example/v1/videos');
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      'Idempotency-Key': jobId,
    });
  });

  test('an upstream 5xx is attempted once, marks the target in cooldown and skips failover', async () => {
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'upstream down' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    );

    await expect(new Dispatcher().dispatchVideoCreate(wokeyRequest, jobId)).rejects.toThrow();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('openrouter.ai');
    expect(await CooldownManager.getInstance().isProviderHealthy('first', 'vid-first')).toBe(false);
  });

  test('a transport error marks the target in cooldown and is not retried on the next candidate', async () => {
    fetch.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(new Dispatcher().dispatchVideoCreate(wokeyRequest, jobId)).rejects.toThrow();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await CooldownManager.getInstance().isProviderHealthy('first', 'vid-first')).toBe(false);
  });

  test('uses the second candidate when the first is in cooldown', async () => {
    await CooldownManager.getInstance().markProviderFailure('first', 'vid-first', 60_000, 'down');
    fetch.mockResolvedValueOnce(wokeyJob('w-2'));

    const result = await new Dispatcher().dispatchVideoCreate(wokeyRequest, jobId);

    expect(result).toMatchObject({
      provider: 'second',
      create: { upstreamJobId: 'w-2' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('wokey.example');
  });

  test('honors provider.ignore by skipping the ignored target', async () => {
    fetch.mockResolvedValueOnce(wokeyJob('w-3'));

    const result = await new Dispatcher().dispatchVideoCreate(
      { ...wokeyRequest, provider: { ignore: ['first'] } },
      jobId
    );

    expect(result.provider).toBe('second');
  });
});

describe('MediaDispatcher.dispatchVideoCreate client lifecycle', () => {
  test('a client disconnect after the create is sent does not abort the upstream request', async () => {
    const client = new AbortController();
    const { promise: sent, resolve: markSent } = Promise.withResolvers<void>();
    const { promise: release, resolve: releaseResponse } = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(async () => {
      markSent();
      return release;
    });

    const pending = new Dispatcher().dispatchVideoCreate(wokeyRequest, jobId, client.signal);
    await sent;
    client.abort();
    releaseResponse(openRouterJob('up-after-disconnect'));
    const result = await pending;

    expect(result.create.upstreamJobId).toBe('up-after-disconnect');
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  test('a rejected input URL is a 400 and never puts the provider in cooldown', async () => {
    const dispatched = new Dispatcher().dispatchVideoCreate(
      {
        ...wokeyRequest,
        provider: { only: ['second'] },
        inputs: [
          {
            role: 'first_frame',
            kind: 'image',
            source: { type: 'url', url: 'http://127.0.0.1/frame.png' },
          },
        ],
      },
      jobId
    );
    const outcome = await dispatched.then(
      () => undefined,
      (error: unknown) => error
    );

    expect(outcome).toMatchObject({ routingContext: { statusCode: 400 } });
    expect(fetch).not.toHaveBeenCalled();
    expect(await CooldownManager.getInstance().isProviderHealthy('second', 'vid-second')).toBe(
      true
    );
  });
});
