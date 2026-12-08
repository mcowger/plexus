import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

import { asFetch } from '../../../../test/test-utils';
import { setConfigForTesting, validateConfig } from '../../../config';
import { VideoRequestValidationError } from '../../../types/video';
import { fetchVideoUpstream } from '../video-upstream';

const target = {
  provider: 'videoProvider',
  model: 'video-model',
  targetApiType: 'openrouter-videos',
};

const fetch = mock<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetch.mockReset();
  fetch.mockResolvedValue(new Response('{}'));
  spyOn(globalThis, 'fetch').mockImplementation(asFetch(fetch));
  setConfigForTesting(
    validateConfig(
      JSON.stringify({
        providers: {
          videoProvider: {
            api_base_url: {
              'openrouter-videos': 'https://openrouter.ai/api/v1',
            },
            api_key: 'secret-key',
            models: { 'video-model': { type: 'video' } },
          },
        },
        models: {},
        keys: {},
      })
    )
  );
});

describe('fetchVideoUpstream', () => {
  test('joins a relative path to the provider base URL with credentials', async () => {
    await fetchVideoUpstream(target, { method: 'GET', url: '/videos/job-1' });

    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://openrouter.ai/api/v1/videos/job-1');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-key' });
  });

  test('fetches a trusted regional absolute URL as-is, with credentials', async () => {
    const regional = 'https://eu.openrouter.ai/api/v1/videos/job-1';
    await fetchVideoUpstream(target, { method: 'GET', url: regional });

    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(regional);
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-key' });
  });

  test('rejects an untrusted absolute URL before any request is sent', () => {
    expect(() =>
      fetchVideoUpstream(target, {
        method: 'GET',
        url: 'https://evil.example/steal',
      })
    ).toThrow(VideoRequestValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('forwards the Range header for content streaming', async () => {
    await fetchVideoUpstream(
      target,
      { method: 'GET', url: '/videos/job-1/content?index=0' },
      { headers: { Range: 'bytes=0-99' } }
    );

    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Range: 'bytes=0-99',
    });
  });

  test('rejects a provider that is no longer configured', () => {
    expect(() =>
      fetchVideoUpstream({ ...target, provider: 'removed' }, { method: 'GET', url: '/videos/x' })
    ).toThrow(VideoRequestValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('follows a redirect to a trusted host with credentials', async () => {
    const regional = 'https://eu.openrouter.ai/api/v1/videos/job-1/content';
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: regional } }))
      .mockResolvedValueOnce(new Response('ok'));

    await fetchVideoUpstream(target, { method: 'GET', url: '/videos/job-1/content' });

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1] ?? [];
    expect(String(url)).toBe(regional);
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-key' });
  });

  test('follows a redirect to an untrusted host without credentials', async () => {
    fetch
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example/video.mp4' },
        })
      )
      .mockResolvedValueOnce(new Response('bytes'));

    await fetchVideoUpstream(target, { method: 'GET', url: '/videos/job-1/content' });

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1] ?? [];
    expect(String(url)).toBe('https://cdn.example/video.mp4');
    expect(init?.headers).not.toHaveProperty('Authorization');
  });

  test('does not follow a non-GET redirect', async () => {
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://openrouter.ai/api/v1/videos/other' },
      })
    );

    const response = await fetchVideoUpstream(target, {
      method: 'POST',
      url: '/videos',
      body: {},
    });

    expect(response.status).toBe(302);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
